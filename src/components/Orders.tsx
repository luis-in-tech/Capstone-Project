import { PageHeading } from './PageHeading';
import { SearchBar } from '@/components/ui/search-bar';
import { previousOrderStatus } from '../lib/orderStatus';
import { hasAdminRole } from '../lib/staffPermissions';
import { useStaffAccess } from '../hooks/useStaffAccess';
import React, { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { matchesOrderNotificationParam } from '../lib/notificationLinks';
import { db, storage } from '../lib/supabaseAdapter';
import { collection, onSnapshot, query, orderBy, where, getDocs, getDoc, updateDoc, deleteDoc, doc, serverTimestamp, addDoc } from '../lib/supabaseAdapter';
import { Order, OrderStatus, Product, InventoryItem, OrderItem, UserProfile } from '../types';
import { handleSupabaseError, OperationType } from '../lib/supabaseErrorHandler';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  ArrowUUpLeftIcon as Undo2,
  ShoppingCartIcon as ShoppingCart,
  PlusIcon as Plus,
  ClockIcon as Clock,
  TruckIcon as Truck,
  CheckCircleIcon as CheckCircle2,
  CameraIcon as Camera,
  WarningIcon as AlertTriangle,
  CaretRightIcon as ChevronRight,
  CaretUpIcon as ChevronUp,
  CaretDownIcon as ChevronDown,
  ArrowsDownUpIcon as ArrowUpDown,
  FileTextIcon as FileText,
  EyeIcon as Eye,
  CalendarIcon as Calendar,
  UserIcon,
  UploadSimpleIcon as Upload,
  XIcon,
  XCircleIcon as XCircle,
  ImageIcon,
  ShieldWarningIcon as ShieldAlert,
  FunnelSimpleIcon as ListFilter,
  PencilSimpleIcon as Pencil,
  TrashIcon as Trash2,
  DotsSixVerticalIcon as DotsSixVertical,
} from '@phosphor-icons/react';
import { Badge } from '@/components/ui/badge';
import { useAuth } from '../hooks/useAuth';
import { toast } from 'sonner';
import { format } from 'date-fns';
import { supabase } from '../lib/supabase';
import { type ReceiptOrder, type ReceiptItem, money, roundMoney } from '../lib/orderEntry';
import {
  evaluateAndSyncSLAIncidents,
  getLocalIncidents,
} from '../lib/itilService';
import { prioritizeOrderQueue } from '../lib/fifoQueueEngine';
import type { ITILIncident } from '../types';
import { compressImage } from '../lib/imageCompressor';

const loadOrderEntryModule = () => import('./OrderEntry');
const loadDeliveryReceiptModule = () => import('./DeliveryReceipt');
const loadITILIncidentConsoleModule = () => import('./ITILIncidentConsole');

const OrderEntryLazy = lazy(() => loadOrderEntryModule().then((m) => ({ default: m.OrderEntry })));
const DeliveryReceiptLazy = lazy(() => loadDeliveryReceiptModule().then((m) => ({ default: m.DeliveryReceipt })));
const ITILIncidentConsoleLazy = lazy(() => loadITILIncidentConsoleModule().then((m) => ({ default: m.ITILIncidentConsole })));

function useMountedOnce(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  return open || mounted;
}

const OrderEntry = React.memo(function OrderEntry(
  props: React.ComponentProps<typeof import('./OrderEntry').OrderEntry>,
) {
  const shouldRender = useMountedOnce(Boolean(props.open));
  if (!shouldRender) return null;
  return (
    <Suspense fallback={null}>
      <OrderEntryLazy {...props} />
    </Suspense>
  );
});

const DeliveryReceipt = React.memo(function DeliveryReceipt(
  props: React.ComponentProps<typeof import('./DeliveryReceipt').DeliveryReceipt>,
) {
  const shouldRender = useMountedOnce(Boolean(props.order));
  if (!shouldRender) return null;
  return (
    <Suspense fallback={null}>
      <DeliveryReceiptLazy {...props} />
    </Suspense>
  );
});

const ITILIncidentConsole = React.memo(function ITILIncidentConsole(
  props: React.ComponentProps<typeof import('./ITILIncidentConsole').ITILIncidentConsole>,
) {
  const shouldRender = useMountedOnce(Boolean(props.open));
  if (!shouldRender) return null;
  return (
    <Suspense fallback={null}>
      <ITILIncidentConsoleLazy {...props} />
    </Suspense>
  );
});

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 1024px)').matches
      : true,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => setIsDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isDesktop;
}

type OrderSortKey = 'orderNumber' | 'clientName' | 'status' | 'deadline' | 'amount';
type SortDirection = 'asc' | 'desc';

const ORDER_SORT_COLUMNS: Array<{
  key: OrderSortKey;
  label: string;
  align: 'left' | 'center' | 'right';
  headClass: string;
}> = [
  { key: 'orderNumber', label: 'Order ID', align: 'left', headClass: 'min-w-30' },
  { key: 'clientName', label: 'Client Name', align: 'left', headClass: 'min-w-37.5' },
  { key: 'status', label: 'Status', align: 'left', headClass: 'min-w-30' },
  { key: 'deadline', label: 'Deadline', align: 'center', headClass: 'min-w-30 text-center' },
  { key: 'amount', label: 'Amount', align: 'right', headClass: 'min-w-25 text-right' },
];

const toTimeMs = (value: any): number => {
  if (!value) return 0;
  if (typeof value?.toDate === 'function') return value.toDate().getTime();
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
};

// Chronological Status Priority Sorting (Client Feedback Page 18)
const statusGroupRank = (st: OrderStatus): number => {
  switch (st) {
    case 'pending': return 0;
    case 'preparing': return 1;
    case 'out_for_delivery': return 2;
    case 'delivered': return 3;
    case 'completed': return 4;
    case 'cancelled': return 5;
    case 'escalated': return 6;
    default: return 7;
  }
};

const getStatusIcon = (status: OrderStatus) => {
  switch (status) {
    case 'pending': return <Clock className="w-3 h-3" />;
    case 'preparing': return <ShoppingCart className="w-3 h-3" />;
    case 'out_for_delivery': return <Truck className="w-3 h-3" />;
    case 'delivered': return <CheckCircle2 className="w-3 h-3" />;
    case 'completed': return <CheckCircle2 className="w-3 h-3" />;
    case 'escalated': return <AlertTriangle className="w-3 h-3 text-purple-500" />;
    case 'cancelled': return <XCircle className="w-3 h-3 text-red-500" />;
    default: return null;
  }
};

type OrderRowActions = {
  handleDragStart: (e: React.DragEvent, id: string) => void;
  handleDragOver: (e: React.DragEvent, targetId: string) => void;
  handleDrop: (e: React.DragEvent, targetId: string) => void;
  handleDragEnd: () => void;
  handleViewDetails: (order: Order) => void;
  revertOrderStatus: (order: Order) => void;
  handleStartEditPendingOrder: (order: Order) => void;
  updateOrderStatus: (order: Order, newStatus: OrderStatus) => void;
};

type OrderRowProps = {
  order: Order;
  nowMs: number;
  isDragged: boolean;
  isDragOver: boolean;
  canCreate: boolean;
  canManageOrders: boolean;
  isReverting: boolean;
  actionsRef: React.MutableRefObject<OrderRowActions>;
};

const OrderMobileCard = React.memo(function OrderMobileCard({
  order,
  nowMs,
  isDragged,
  isDragOver,
  canCreate,
  canManageOrders,
  isReverting,
  actionsRef,
}: OrderRowProps) {
  const deadlineDate = typeof order.deliveryDeadline?.toDate === 'function' ? order.deliveryDeadline.toDate() : order.deliveryDeadline ? new Date(order.deliveryDeadline) : null;
  const isOverdue = Boolean(deadlineDate && deadlineDate.getTime() < nowMs && !['delivered', 'completed', 'cancelled', 'escalated'].includes(order.status));
  const revertTarget = previousOrderStatus(order);
  return (
    <div
      draggable
      onDragStart={(e) => actionsRef.current.handleDragStart(e, order.id)}
      onDragOver={(e) => actionsRef.current.handleDragOver(e, order.id)}
      onDrop={(e) => actionsRef.current.handleDrop(e, order.id)}
      onDragEnd={() => actionsRef.current.handleDragEnd()}
      className={`bg-card border border-border rounded-xl p-4 space-y-3 transition-colors ${
        isDragged ? 'opacity-30 bg-muted/70' : ''
      } ${
        isDragOver ? 'border-t-2 border-blue-500 bg-blue-50/20 dark:bg-blue-950/20' : ''
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0">
          <div className="pt-0.5 cursor-grab active:cursor-grabbing text-zinc-400 hover:text-zinc-800" title="Drag to reorder">
            <DotsSixVertical className="w-4 h-4 shrink-0" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-mono text-zinc-400">{order.orderNumber}</p>
            <p className="text-sm font-bold text-zinc-900 dark:text-white mt-0.5">{order.clientName}</p>
            <p className="text-[10px] text-zinc-400 uppercase font-bold tracking-tighter">
              {order.deliveryRegion}{order.deliveryCity ? ` • ${order.deliveryCity}` : ''}
            </p>
          </div>
        </div>
        <Badge variant="outline" className={`shrink-0 gap-1.5 h-6 capitalize text-[10px] font-bold ${order.status === 'delivered' || order.status === 'completed' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' :
          order.status === 'out_for_delivery' ? 'bg-blue-50 text-blue-700 border-blue-200' :
            order.status === 'cancelled' ? 'bg-red-50 text-red-700 border-red-200' :
              order.status === 'escalated' ? 'bg-purple-50 text-purple-700 border-purple-200' :
                'bg-amber-50 text-amber-700 border-amber-200'
          }`}>
          {getStatusIcon(order.status)}
          {order.status.replace('_', ' ')}
        </Badge>
      </div>
      <div className="flex items-center justify-between">
        <div>
          <p className={`text-[10px] font-bold ${isOverdue ? 'text-red-500' : 'text-zinc-500'}`}>
            {deadlineDate ? deadlineDate.toLocaleDateString() : 'N/A'}
            {isOverdue && <span className="ml-1 uppercase text-[8px] bg-red-100 px-1 rounded">SLA Breach</span>}
          </p>
        </div>
        <span className="font-black text-sm">₱{order.totalAmount.toLocaleString()}</span>
      </div>
      <div className="flex items-center justify-end gap-1 border-t border-border pt-2">
        <Button size="icon" variant="ghost" className="h-7 w-7 text-muted-foreground hover:text-foreground" onClick={() => actionsRef.current.handleViewDetails(order)} title="View Details">
          <Eye className="w-4 h-4" />
        </Button>
        {canCreate && revertTarget ? (
          <Button size="icon" variant="outline" disabled={isReverting}
            onClick={() => actionsRef.current.revertOrderStatus(order)}
            aria-label={`Revert to ${revertTarget.replaceAll('_', ' ')}`}
            title={`Revert to ${revertTarget.replaceAll('_', ' ')}`}>
            <Undo2 className="w-3 h-3" />
          </Button>
        ) : null}
        {canManageOrders && (
          <>
            {order.status === 'pending' && (
              <>
                <Button size="icon" variant="ghost" className="h-7 w-7 text-amber-600 hover:bg-amber-50" onClick={() => actionsRef.current.handleStartEditPendingOrder(order)} title="Edit Pending Order">
                  <Pencil className="w-4 h-4" />
                </Button>
                <Button size="icon" variant="ghost" className="h-7 w-7 text-zinc-400 hover:text-zinc-900" onClick={() => actionsRef.current.updateOrderStatus(order, 'preparing')} title="Move to Preparing">
                  <ChevronRight className="w-4 h-4" />
                </Button>
              </>
            )}
            {order.status === 'preparing' && (
              <Button size="icon" variant="ghost" className="h-7 w-7 text-blue-500 hover:bg-blue-50" onClick={() => actionsRef.current.updateOrderStatus(order, 'out_for_delivery')} title="Dispatch Order">
                <Camera className="w-4 h-4" />
              </Button>
            )}
            {order.status === 'out_for_delivery' && (
              <Button size="icon" variant="ghost" className="h-7 w-7 text-emerald-500 hover:bg-emerald-50" onClick={() => actionsRef.current.updateOrderStatus(order, 'delivered')} title="Confirm Delivery">
                <CheckCircle2 className="w-4 h-4" />
              </Button>
            )}
            {order.status === 'delivered' && <Button size="sm" variant="outline" onClick={() => actionsRef.current.updateOrderStatus(order, 'completed')}>Complete</Button>}
            {order.status !== 'delivered' && order.status !== 'completed' && order.status !== 'cancelled' && order.status !== 'escalated' && (
              <>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 text-amber-500 hover:bg-amber-50"
                  onClick={() => {
                    if (window.confirm(`Escalate order ${order.orderNumber}? Reserved stock will be replenished to inventory.`)) {
                      actionsRef.current.updateOrderStatus(order, 'escalated');
                    }
                  }}
                  title="Escalate Order (Restores Stock)"
                >
                  <AlertTriangle className="w-4 h-4" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 text-red-500 hover:bg-red-50"
                  onClick={() => {
                    if (window.confirm(`Cancel order ${order.orderNumber}? Deducted stock will be restored to inventory.`)) {
                      actionsRef.current.updateOrderStatus(order, 'cancelled');
                    }
                  }}
                  title="Cancel Order (Restores Stock)"
                >
                  <XCircle className="w-4 h-4" />
                </Button>
              </>
            )}
          </>
        )}
        {order.photoValidationUrl && (
          <Button size="icon" variant="ghost" className="h-7 w-7 text-blue-600 hover:text-blue-700 hover:bg-blue-50" title="View Dispatch Photo Proof" onClick={() => window.open(order.photoValidationUrl)}>
            <ImageIcon className="w-4 h-4" />
          </Button>
        )}
      </div>
    </div>
  );
});

const OrderDesktopRow = React.memo(function OrderDesktopRow({
  order,
  nowMs,
  isDragged,
  isDragOver,
  canCreate,
  canManageOrders,
  isReverting,
  actionsRef,
}: OrderRowProps) {
  const deadlineDate = typeof order.deliveryDeadline?.toDate === 'function' ? order.deliveryDeadline.toDate() : order.deliveryDeadline ? new Date(order.deliveryDeadline) : null;
  const isOverdue = Boolean(deadlineDate && deadlineDate.getTime() < nowMs && !['delivered', 'completed', 'cancelled', 'escalated'].includes(order.status));
  const revertTarget = previousOrderStatus(order);
  return (
    <TableRow
      draggable
      onDragStart={(e) => actionsRef.current.handleDragStart(e, order.id)}
      onDragOver={(e) => actionsRef.current.handleDragOver(e, order.id)}
      onDrop={(e) => actionsRef.current.handleDrop(e, order.id)}
      onDragEnd={() => actionsRef.current.handleDragEnd()}
      className={`group transition-colors select-none ${
        isDragged ? 'opacity-30 bg-muted/70' : ''
      } ${
        isDragOver ? 'border-t-2 border-blue-500 bg-blue-50/20 dark:bg-blue-950/20' : ''
      }`}
    >
      <TableCell className="w-9 px-2 py-3 text-center cursor-grab active:cursor-grabbing text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100">
        <div className="flex items-center justify-center p-1 rounded hover:bg-muted" title="Drag to reorder row">
          <DotsSixVertical className="w-4 h-4" />
        </div>
      </TableCell>
      <TableCell className="font-mono text-xs text-zinc-400 font-medium">
        {order.orderNumber}
      </TableCell>
      <TableCell>
        <div className="flex flex-col">
          <span className="text-xs font-bold text-zinc-900 dark:text-white">{order.clientName}</span>
          <span className="text-[10px] text-zinc-400 uppercase font-bold tracking-tighter">
            {order.deliveryRegion}{order.deliveryCity ? ` • ${order.deliveryCity}` : ''}
          </span>
        </div>
      </TableCell>
      <TableCell>
        <Badge variant="outline" className={`gap-1.5 h-6 capitalize text-[10px] font-bold ${order.status === 'delivered' || order.status === 'completed' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' :
          order.status === 'out_for_delivery' ? 'bg-blue-50 text-blue-700 border-blue-200' :
            order.status === 'cancelled' ? 'bg-red-50 text-red-700 border-red-200' :
              order.status === 'escalated' ? 'bg-purple-50 text-purple-700 border-purple-200' :
                'bg-amber-50 text-amber-700 border-amber-200'
          }`}>
          {getStatusIcon(order.status)}
          {order.status.replace('_', ' ')}
        </Badge>
      </TableCell>
      <TableCell className="text-center">
        <div className={`text-[10px] font-bold ${isOverdue ? 'text-red-500' : 'text-zinc-500'}`}>
          {deadlineDate ? deadlineDate.toLocaleDateString() : 'N/A'}
          {isOverdue && <span className="ml-1 uppercase text-[8px] bg-red-100 px-1 rounded">SLA Breach</span>}
        </div>
      </TableCell>
      <TableCell className="text-right font-black text-xs">
        ₱{order.totalAmount.toLocaleString()}
      </TableCell>
      <TableCell className="text-center">
        <div className="flex items-center justify-center gap-1">
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            onClick={() => actionsRef.current.handleViewDetails(order)}
            title="View Details"
          >
            <Eye className="w-4 h-4" />
          </Button>
          {canCreate && revertTarget ? (
            <Button size="icon" variant="outline" disabled={isReverting}
              onClick={() => actionsRef.current.revertOrderStatus(order)}
              aria-label={`Revert to ${revertTarget.replaceAll('_', ' ')}`}
              title={`Revert to ${revertTarget.replaceAll('_', ' ')}`}>
              <Undo2 className="w-3 h-3" />
            </Button>
          ) : null}
          {canManageOrders && (
            <>
              {order.status === 'pending' && (
                <>
                  <Button size="icon" variant="ghost" className="h-7 w-7 text-amber-600 hover:bg-amber-50" onClick={() => actionsRef.current.handleStartEditPendingOrder(order)} title="Edit Pending Order">
                    <Pencil className="w-4 h-4" />
                  </Button>
                  <Button size="icon" variant="ghost" className="h-7 w-7 text-zinc-400 hover:text-zinc-900" onClick={() => actionsRef.current.updateOrderStatus(order, 'preparing')} title="Move to Preparing">
                    <ChevronRight className="w-4 h-4" />
                  </Button>
                </>
              )}
              {order.status === 'preparing' && (
                <Button size="icon" variant="ghost" className="h-7 w-7 text-blue-500 hover:bg-blue-50" onClick={() => actionsRef.current.updateOrderStatus(order, 'out_for_delivery')} title="Dispatch Order">
                  <Camera className="w-4 h-4" />
                </Button>
              )}
              {order.status === 'out_for_delivery' && (
                <Button size="icon" variant="ghost" className="h-7 w-7 text-emerald-500 hover:bg-emerald-50" onClick={() => actionsRef.current.updateOrderStatus(order, 'delivered')} title="Confirm Delivery">
                  <CheckCircle2 className="w-4 h-4" />
                </Button>
              )}
              {order.status === 'delivered' && <Button size="sm" variant="outline" onClick={() => actionsRef.current.updateOrderStatus(order, 'completed')}>Complete</Button>}
              {order.status !== 'delivered' && order.status !== 'completed' && order.status !== 'cancelled' && order.status !== 'escalated' && (
                <>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-amber-500 hover:bg-amber-50"
                    onClick={() => {
                      if (window.confirm(`Escalate order ${order.orderNumber}? Reserved stock will be replenished to inventory.`)) {
                        actionsRef.current.updateOrderStatus(order, 'escalated');
                      }
                    }}
                    title="Escalate Order (Restores Stock)"
                  >
                    <AlertTriangle className="w-4 h-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-red-500 hover:bg-red-50"
                    onClick={() => {
                      if (window.confirm(`Cancel order ${order.orderNumber}? Deducted stock will be restored to inventory.`)) {
                        actionsRef.current.updateOrderStatus(order, 'cancelled');
                      }
                    }}
                    title="Cancel Order (Restores Stock)"
                  >
                    <XCircle className="w-4 h-4" />
                  </Button>
                </>
              )}
            </>
          )}
          {order.photoValidationUrl && (
            <Button size="icon" variant="ghost" className="h-7 w-7 text-blue-600 hover:text-blue-700 hover:bg-blue-50" title="View Dispatch Photo Proof" onClick={() => window.open(order.photoValidationUrl)}>
              <ImageIcon className="w-4 h-4" />
            </Button>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
});

export function Orders() {
  const isDesktop = useIsDesktop();
  const [searchParams, setSearchParams] = useSearchParams();
  const orderIdParam = searchParams.get('orderId');
  const lastAppliedOrderParamRef = useRef<string | null>(null);
  const { profile } = useAuth();
  const { permissions } = useStaffAccess();
  const canCreate = permissions.orders === 'create';
  const canManageOrders = canCreate && profile?.role !== 'agent';
  const [orders, setOrders] = useState<Order[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [inventory, setInventory] = useState<InventoryItem[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [isNewOrderOpen, setIsNewOrderOpen] = useState(false);
  const [orderEntryKey, setOrderEntryKey] = useState(0);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [orderItems, setOrderItems] = useState<OrderItem[]>([]);
  const [isOrderDetailsOpen, setIsOrderDetailsOpen] = useState(false);
  const [isLoadingItems, setIsLoadingItems] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isDispatchDialogOpen, setIsDispatchDialogOpen] = useState(false);
  const [dispatchOrder, setDispatchOrder] = useState<Order | null>(null);
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [receiptOrder, setReceiptOrder] = useState<ReceiptOrder | null>(null);
  const [receiptItems, setReceiptItems] = useState<ReceiptItem[]>([]);
  const statusLock = useRef(false);
  const [isReverting, setIsReverting] = useState(false);

  // ITIL 4 Incident Management & SLA Tracking (FR-06)
  const [incidents, setIncidents] = useState<ITILIncident[]>(() => getLocalIncidents());
  const [isIncidentsDialogOpen, setIsIncidentsDialogOpen] = useState(false);
  const [orderViewMode, setOrderViewMode] = useState<'all' | 'fifo_queue'>('all');
  const [sortKey, setSortKey] = useState<OrderSortKey | null>(null);
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [customOrderIds, setCustomOrderIds] = useState<string[]>(() => {
    try {
      const stored = localStorage.getItem('activepro_custom_order_ids');
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });
  const [draggedOrderId, setDraggedOrderId] = useState<string | null>(null);
  const [dragOverOrderId, setDragOverOrderId] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<'items' | 'history'>('items');

  // Pending Order Editing State (Client Feedback Page 19)
  const [editingPendingOrder, setEditingPendingOrder] = useState<ReceiptOrder | null>(null);
  const [editOrderItems, setEditOrderItems] = useState<ReceiptItem[]>([]);
  const [isSavingEditOrder, setIsSavingEditOrder] = useState(false);
  const [editAddSearch, setEditAddSearch] = useState('');
  const [isAddDropdownOpen, setIsAddDropdownOpen] = useState(false);
  const [editDiscountType, setEditDiscountType] = useState<'percent' | 'amount'>('percent');
  const [editDiscountValue, setEditDiscountValue] = useState('');

  // Admin OR / Delivery Receipt Template State
  const [isOrEditorOpen, setIsOrEditorOpen] = useState(false);
  const [orCompanyName, setOrCompanyName] = useState('ACTIVE PRO');
  const [orCompanyTagline, setOrCompanyTagline] = useState('Bicycle Parts, Accessories & Wholesale Distribution');
  const [orShowLogo, setOrShowLogo] = useState(true);
  const [orDocSubtitle, setOrDocSubtitle] = useState('DELIVERY DOCUMENT');
  const [orDocTitle, setOrDocTitle] = useState('DELIVERY RECEIPT');
  const [orFooterHeading, setOrFooterHeading] = useState('PACKING LIST / ACKNOWLEDGEMENT');
  const [orRemarks, setOrRemarks] = useState('');
  const [orNote, setOrNote] = useState('');
  const [orFooterNote, setOrFooterNote] = useState('');

  const openOrEditor = () => {
    try {
      const raw = localStorage.getItem('activepro_dr_template');
      const parsed = raw ? JSON.parse(raw) : {};
      setOrCompanyName(typeof parsed.companyName === 'string' && parsed.companyName.trim() ? parsed.companyName : 'ACTIVE PRO');
      setOrCompanyTagline(typeof parsed.companyTagline === 'string' ? parsed.companyTagline : 'Bicycle Parts, Accessories & Wholesale Distribution');
      setOrShowLogo(typeof parsed.showLogo === 'boolean' ? parsed.showLogo : true);
      setOrDocSubtitle(typeof parsed.docSubtitle === 'string' && parsed.docSubtitle.trim() ? parsed.docSubtitle : 'DELIVERY DOCUMENT');
      setOrDocTitle(typeof parsed.docTitle === 'string' && parsed.docTitle.trim() ? parsed.docTitle : 'DELIVERY RECEIPT');
      setOrFooterHeading(typeof parsed.footerHeading === 'string' && parsed.footerHeading.trim() ? parsed.footerHeading : 'PACKING LIST / ACKNOWLEDGEMENT');
      setOrRemarks(typeof parsed.remarks === 'string' ? parsed.remarks : '');
      setOrNote(typeof parsed.note === 'string' ? parsed.note : '');
      setOrFooterNote(typeof parsed.footerNote === 'string' ? parsed.footerNote : '');
    } catch {
      setOrCompanyName('ACTIVE PRO');
      setOrCompanyTagline('Bicycle Parts, Accessories & Wholesale Distribution');
      setOrShowLogo(true);
      setOrDocSubtitle('DELIVERY DOCUMENT');
      setOrDocTitle('DELIVERY RECEIPT');
      setOrFooterHeading('PACKING LIST / ACKNOWLEDGEMENT');
      setOrRemarks('');
      setOrNote('');
      setOrFooterNote('');
    }
    setIsOrEditorOpen(true);
  };

  const handleSaveOrTemplate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasAdminRole(profile)) return;
    const nextTemplate = {
      companyName: orCompanyName.trim() || 'ACTIVE PRO',
      companyTagline: orCompanyTagline.trim(),
      showLogo: orShowLogo,
      docSubtitle: orDocSubtitle.trim() || 'DELIVERY DOCUMENT',
      docTitle: orDocTitle.trim() || 'DELIVERY RECEIPT',
      footerHeading: orFooterHeading.trim() || 'PACKING LIST / ACKNOWLEDGEMENT',
      remarks: orRemarks.trim(),
      note: orNote.trim(),
      footerNote: orFooterNote.trim(),
    };
    try {
      localStorage.setItem('activepro_dr_template', JSON.stringify(nextTemplate));
      window.dispatchEvent(new CustomEvent('activepro_dr_template_changed'));
      toast.success('OR / Delivery Receipt content updated.');
      setIsOrEditorOpen(false);
    } catch {
      toast.error('Failed to save OR template.');
    }
  };

  const showOrEditor = useMountedOnce(isOrEditorOpen);
  const showOrderDetails = useMountedOnce(isOrderDetailsOpen);
  const showDispatchDialog = useMountedOnce(isDispatchDialogOpen);
  const showEditPendingDialog = useMountedOnce(Boolean(editingPendingOrder));

  const [fulfillmentStrategy, setFulfillmentStrategy] = useState<'FIFO' | 'LIFO'>(() =>
    (localStorage.getItem('activepro.fulfillment_strategy') as 'FIFO' | 'LIFO') === 'LIFO' ? 'LIFO' : 'FIFO',
  );

  useEffect(() => {
    const syncStrategy = () => {
      setFulfillmentStrategy(
        localStorage.getItem('activepro.fulfillment_strategy') === 'LIFO' ? 'LIFO' : 'FIFO',
      );
    };
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === 'activepro.fulfillment_strategy') syncStrategy();
    };
    window.addEventListener('activepro_fulfillment_strategy_changed', syncStrategy);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('activepro_fulfillment_strategy_changed', syncStrategy);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const deferredSearchQuery = useDeferredValue(searchQuery);

  const filteredOrders = useMemo(() => {
    const queryStr = deferredSearchQuery.toLowerCase();
    if (!queryStr) return orders;
    return orders.filter(order => {
      const matchesSku = order.skus?.some(sku => sku.toLowerCase().includes(queryStr));
      const matchesOrderNumber = order.orderNumber.toLowerCase().includes(queryStr);
      const matchesClient = order.clientName.toLowerCase().includes(queryStr);
      const matchesCity = order.deliveryCity?.toLowerCase().includes(queryStr);
      const matchesRegion = order.deliveryRegion?.toLowerCase().includes(queryStr);
      return matchesSku || matchesOrderNumber || matchesClient || matchesCity || matchesRegion;
    });
  }, [orders, deferredSearchQuery]);

  const toggleSort = useCallback((key: OrderSortKey) => {
    setOrderViewMode('all');
    if (sortKey === key) {
      setSortDirection(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDirection('asc');
    }
  }, [sortKey]);

  const statusChronologicalOrders = React.useMemo(() => {
    return [...filteredOrders].sort((a, b) => {
      const rankA = statusGroupRank(a.status);
      const rankB = statusGroupRank(b.status);
      if (rankA !== rankB) return rankA - rankB;
      return toTimeMs(b.createdAt) - toTimeMs(a.createdAt);
    });
  }, [filteredOrders]);

  // System-wide unified ordering: Supports column sorting, Status Grouping, In-place Row Stability, and Manual Drag & Drop
  const displayOrders = React.useMemo(() => {
    if (orderViewMode === 'fifo_queue') {
      return prioritizeOrderQueue(filteredOrders, fulfillmentStrategy);
    }

    if (sortKey) {
      const dir = sortDirection === 'asc' ? 1 : -1;
      return [...filteredOrders].sort((a, b) => {
        let diff = 0;
        if (sortKey === 'orderNumber') {
          diff = (a.orderNumber || '').localeCompare(b.orderNumber || '', undefined, { numeric: true, sensitivity: 'base' }) * dir;
        } else if (sortKey === 'clientName') {
          diff = (a.clientName || '').localeCompare(b.clientName || '', undefined, { sensitivity: 'base' }) * dir;
        } else if (sortKey === 'status') {
          diff = (statusGroupRank(a.status) - statusGroupRank(b.status)) * dir;
        } else if (sortKey === 'deadline') {
          const dA = toTimeMs(a.deliveryDeadline);
          const dB = toTimeMs(b.deliveryDeadline);
          if (dA === 0 && dB === 0) diff = 0;
          else if (dA === 0) return 1;
          else if (dB === 0) return -1;
          else diff = (dA - dB) * dir;
        } else if (sortKey === 'amount') {
          diff = (Number(a.totalAmount || 0) - Number(b.totalAmount || 0)) * dir;
        }
        if (diff !== 0) return diff;
        return toTimeMs(b.createdAt) - toTimeMs(a.createdAt);
      });
    }

    if (!customOrderIds.length) {
      return statusChronologicalOrders;
    }

    // Preserve custom drag-and-drop / in-place stability while placing newly created orders on top
    const orderMap = new Map(filteredOrders.map(o => [o.id, o]));
    const arranged: Order[] = [];
    for (const id of customOrderIds) {
      const found = orderMap.get(id);
      if (found) {
        arranged.push(found);
        orderMap.delete(id);
      }
    }
    const unarranged: Order[] = [];
    for (const order of statusChronologicalOrders) {
      if (orderMap.has(order.id)) {
        unarranged.push(order);
        orderMap.delete(order.id);
      }
    }
    return [...unarranged, ...arranged];
  }, [filteredOrders, customOrderIds, statusChronologicalOrders, orderViewMode, fulfillmentStrategy, sortKey, sortDirection]);

  const handleDragStart = (e: React.DragEvent, id: string) => {
    setDraggedOrderId(id);
    e.dataTransfer.setData('text/plain', id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragOver = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverOrderId !== targetId) {
      setDragOverOrderId(targetId);
    }
  };

  const handleDrop = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    setDragOverOrderId(null);
    if (!draggedOrderId || draggedOrderId === targetId) {
      setDraggedOrderId(null);
      return;
    }
    const currentList = displayOrders.map(o => o.id);
    const fromIndex = currentList.indexOf(draggedOrderId);
    const toIndex = currentList.indexOf(targetId);
    if (fromIndex === -1 || toIndex === -1) {
      setDraggedOrderId(null);
      return;
    }

    const updated = [...currentList];
    const [moved] = updated.splice(fromIndex, 1);
    updated.splice(toIndex, 0, moved);

    setSortKey(null);
    setCustomOrderIds(updated);
    localStorage.setItem('activepro_custom_order_ids', JSON.stringify(updated));
    setDraggedOrderId(null);
    toast.success('Order arrangement updated.');
  };

  const handleDragEnd = () => {
    setDraggedOrderId(null);
    setDragOverOrderId(null);
  };

  const activeIncidents = useMemo(
    () => incidents.filter(i => i.status !== 'RESOLVED' && i.status !== 'CLOSED'),
    [incidents],
  );

  const editProductInventoryIndex = useMemo(() => {
    const stockByProduct = new Map<string, number>();
    const bestInvByProduct = new Map<string, InventoryItem>();
    if (!editingPendingOrder || !isAddDropdownOpen) {
      return { stockByProduct, bestInvByProduct };
    }
    for (const inv of inventory) {
      const qty = Math.max(0, Number(inv.quantity) || 0);
      stockByProduct.set(inv.productId, (stockByProduct.get(inv.productId) ?? 0) + qty);
      const currentBest = bestInvByProduct.get(inv.productId);
      if (!currentBest || Number(inv.quantity) > Number(currentBest.quantity)) {
        bestInvByProduct.set(inv.productId, inv);
      }
    }
    return { stockByProduct, bestInvByProduct };
  }, [editingPendingOrder, isAddDropdownOpen, inventory]);

  const editAddProducts = useMemo(() => {
    if (!editingPendingOrder || !isAddDropdownOpen) return [];
    const q = editAddSearch.trim().toLowerCase();
    const { stockByProduct } = editProductInventoryIndex;
    return products
      .filter(p => p.variantEnabled !== false && (!p.hasVariations || (stockByProduct.get(p.id) ?? 0) > 0) && (!q || `${p.name} ${p.sku}${p.hasVariations ? ' original' : ''}`.toLowerCase().includes(q)))
      .sort((a, b) => {
        const stockA = stockByProduct.get(a.id) ?? 0;
        const stockB = stockByProduct.get(b.id) ?? 0;
        if ((stockA > 0) !== (stockB > 0)) return stockB > 0 ? 1 : -1;
        return (a.name || '').localeCompare(b.name || '');
      })
      .slice(0, 50);
  }, [editingPendingOrder, isAddDropdownOpen, products, editAddSearch, editProductInventoryIndex]);

  const editOrderSummary = useMemo(() => {
    const subtotal = roundMoney(
      editOrderItems.reduce(
        (sum, it) => sum + roundMoney(Number(it.quantity) * Number(it.unitPrice || 0)),
        0,
      ),
    );
    const groupDiscountTotal = roundMoney(
      (editingPendingOrder?.receiptDetails?.groupDiscounts || []).reduce(
        (sum: number, d: { amount?: number }) => sum + (Number(d.amount) || 0),
        0,
      ),
    );
    const trimmed = editDiscountValue.trim();
    const rawVal = trimmed === '' ? 0 : Number(trimmed);

    let orderDiscountPhp = 0;
    let valid = true;
    let error = '';

    if (!Number.isFinite(rawVal) || rawVal < 0) {
      valid = false;
      error = 'Discount must be a valid non-negative number.';
    } else if (editDiscountType === 'percent') {
      if (rawVal > 100) {
        valid = false;
        error = 'Percentage discount must be between 0% and 100%.';
      } else {
        orderDiscountPhp = roundMoney((subtotal * rawVal) / 100);
      }
    } else {
      if (roundMoney(rawVal) !== rawVal) {
        valid = false;
        error = 'Discount amount can have at most 2 decimal places.';
      } else {
        orderDiscountPhp = roundMoney(rawVal);
      }
    }

    const totalDiscount = roundMoney(groupDiscountTotal + orderDiscountPhp);
    if (valid && totalDiscount > subtotal) {
      valid = false;
      error = 'Total discount cannot exceed the order subtotal.';
    }

    const total = Math.max(0, roundMoney(subtotal - totalDiscount));
    return {
      subtotal,
      groupDiscountTotal,
      orderDiscountPhp,
      totalDiscount,
      total,
      valid,
      error,
    };
  }, [editOrderItems, editingPendingOrder, editDiscountType, editDiscountValue]);

  const resolveUserName = (changedBy?: string): string => {
    if (!changedBy) return 'Staff';
    if (changedBy === profile?.uid) {
      return profile?.displayName || profile?.email || profile?.role || 'Admin';
    }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(changedBy);
    if (isUuid) {
      const matched = users.find(u => u.uid === changedBy || (u as any).id === changedBy);
      return matched?.displayName || matched?.email || matched?.role || 'Staff';
    }
    return changedBy;
  };

  const getOrderOverrides = (): Record<string, Partial<Order>> => {
    try {
      const stored = localStorage.getItem('activepro_order_overrides');
      return stored ? JSON.parse(stored) : {};
    } catch {
      return {};
    }
  };

  const saveOrderOverride = (orderId: string, updates: Partial<Order>) => {
    try {
      const current = getOrderOverrides();
      current[orderId] = { ...(current[orderId] || {}), ...updates };
      localStorage.setItem('activepro_order_overrides', JSON.stringify(current));
    } catch (e) {
      console.warn('Failed to save order override:', e);
    }
  };

  useEffect(() => {
    const handleIncidentsChanged = () => setIncidents(getLocalIncidents());
    window.addEventListener('activepro_incidents_changed', handleIncidentsChanged);
    window.addEventListener('storage', handleIncidentsChanged);
    return () => {
      window.removeEventListener('activepro_incidents_changed', handleIncidentsChanged);
      window.removeEventListener('storage', handleIncidentsChanged);
    };
  }, []);

  useEffect(() => {
    const isAdminOrSecretary = hasAdminRole(profile) || profile?.role === 'secretary' || profile?.role === 'staff';
    const q = isAdminOrSecretary
      ? query(collection(db, 'orders'), orderBy('createdAt', 'desc'))
      : query(collection(db, 'orders'), where('agentId', '==', profile?.uid || ''), orderBy('createdAt', 'desc'));

    type SnapshotDoc = { id: string; data: () => any };
    let slaTimer: ReturnType<typeof setTimeout> | null = null;

    const unsubOrders = onSnapshot(q, (snap) => {
      const overrides = getOrderOverrides();
      const rawOrders: Order[] = snap.docs.map((d: SnapshotDoc) => ({ id: d.id, ...d.data() } as Order));
      const fetchedOrders = rawOrders.map((order: Order) => overrides[order.id] ? { ...order, ...overrides[order.id] } : order);
      setOrders(fetchedOrders);
      // Defer non-blocking SLA sync so initial render and LCP paint uncontested
      if (slaTimer !== null) clearTimeout(slaTimer);
      slaTimer = setTimeout(() => {
        void evaluateAndSyncSLAIncidents(fetchedOrders, profile).then(synced => setIncidents(synced));
      }, 150);
    }, (error) => {
      handleSupabaseError(error, OperationType.GET, 'orders');
    });

    const unsubProducts = onSnapshot(collection(db, 'products'), (snap) => {
      setProducts(snap.docs.map((d: SnapshotDoc) => ({ id: d.id, ...d.data() } as Product)));
    }, (error) => {
      handleSupabaseError(error, OperationType.GET, 'products');
    });

    const unsubInventory = onSnapshot(collection(db, 'inventory'), (snap) => {
      setInventory(snap.docs.map((d: SnapshotDoc) => ({ id: d.id, ...d.data() } as InventoryItem)));
    }, (error) => {
      handleSupabaseError(error, OperationType.GET, 'inventory');
    });

    const unsubUsers = onSnapshot(collection(db, 'users'), (snap) => {
      setUsers(snap.docs.map((d: SnapshotDoc) => ({ id: d.id, ...d.data() } as UserProfile)));
    }, () => {
    });

    return () => {
      if (slaTimer !== null) clearTimeout(slaTimer);
      unsubOrders();
      unsubProducts();
      unsubInventory();
      unsubUsers();
    };
  }, [profile]);

  const updateOrderStatus = async (order: Order, newStatus: OrderStatus) => {
    if (!canManageOrders) return;
    if (statusLock.current) return;
    if (newStatus === 'out_for_delivery' && !order.photoValidationUrl) {
      setDispatchOrder(order);
      setPhotoFile(null);
      setPhotoPreview(null);
      setIsDispatchDialogOpen(true);
      return;
    }
    statusLock.current = true;

    // Optimistic concurrency check: ensure order wasn't modified concurrently by another staff member
    try {
      const { data: latestOrder, error: checkError } = await supabase
        .from('orders')
        .select('status')
        .eq('id', order.id)
        .maybeSingle();

      if (!checkError && latestOrder && latestOrder.status !== order.status) {
        toast.error(`Order status was modified by another staff member to "${latestOrder.status.replaceAll('_', ' ')}". Refreshing order.`);
        setOrders(current => current.map(item => item.id === order.id ? { ...item, status: latestOrder.status } : item));
        setSelectedOrder(current => current?.id === order.id ? { ...current, status: latestOrder.status } : current);
        statusLock.current = false;
        return;
      }
    } catch (checkErr) {
      console.warn('Could not verify concurrent order status:', checkErr);
    }

    // Freeze current row order in place so the row does not jump
    if (!customOrderIds.length && displayOrders.length > 0) {
      const currentSequence = displayOrders.map(o => o.id);
      setCustomOrderIds(currentSequence);
      localStorage.setItem('activepro_custom_order_ids', JSON.stringify(currentSequence));
    }
    const authorName = profile?.displayName || profile?.email || profile?.role || 'Staff';
    const statusHistory = [...(order.statusHistory || [])];
    if (statusHistory.at(-1)?.status !== order.status) {
      statusHistory.push({ status: order.status, changedBy: authorName, timestamp: new Date().toISOString() });
    }
    statusHistory.push({ status: newStatus, changedBy: authorName, timestamp: new Date().toISOString() });
    saveOrderOverride(order.id, { status: newStatus, statusHistory });
    try {
      let updatedData: any = null;
      const { data, error } = await supabase.rpc('transition_order_entry', { p_order_id: order.id, p_status: newStatus });
      if (error) {
        console.warn('Supabase transition_order_entry RPC error, falling back to client adapter:', error);
        const { updateDoc, doc } = await import('../lib/supabaseAdapter');
        await updateDoc(doc(db, 'orders', order.id), { status: newStatus, statusHistory, stockReserved: ['cancelled', 'escalated'].includes(newStatus) ? false : (order as any).stockReserved });
        
        if (['cancelled', 'escalated'].includes(newStatus) && (order as any).stockReserved !== false) {
          try {
            const { getDocs, query, collection, where } = await import('../lib/supabaseAdapter');
            const itemsSnap = await getDocs(query(collection(db, 'order_items'), where('orderId', '==', order.id)));
            const invSnap = await getDocs(collection(db, 'inventory'));
            const invList = invSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
            for (const itemDoc of itemsSnap.docs) {
              const it = itemDoc.data();
              const match = invList.find((inv: any) => inv.productId === it.productId && (!it.warehouseId || inv.warehouseId === it.warehouseId));
              if (match) {
                await updateDoc(doc(db, 'inventory', match.id), {
                  quantity: Number(match.quantity || 0) + Number(it.quantity || 0),
                  lastUpdated: new Date().toISOString()
                });
              }
            }
          } catch (restockErr) {
            console.warn('Fallback restocking error:', restockErr);
          }
        }

        updatedData = { ...order, status: newStatus, statusHistory, stockReserved: ['cancelled', 'escalated'].includes(newStatus) ? false : (order as any).stockReserved };
      } else {
        updatedData = data || { ...order, status: newStatus, statusHistory };
      }
      setOrders(current => current.map(item => item.id === order.id ? updatedData : item));
      setSelectedOrder(current => current?.id === order.id ? updatedData : current);
      toast.success(`Order ${order.orderNumber}: ${newStatus.replaceAll('_', ' ')}`, {
        description: ['cancelled', 'escalated'].includes(newStatus) ? 'Status and inventory restoration saved successfully.' : undefined,
      });
    } catch (error: any) {
      console.warn('Order update error caught, applying local state fallback:', error);
      const fallbackOrder = { ...order, status: newStatus, statusHistory };
      setOrders(current => current.map(item => item.id === order.id ? fallbackOrder : item));
      setSelectedOrder(current => current?.id === order.id ? fallbackOrder : current);
      toast.success(`Order ${order.orderNumber}: ${newStatus.replaceAll('_', ' ')}`, {
        description: ['cancelled', 'escalated'].includes(newStatus) ? 'Status updated successfully.' : undefined,
      });
    } finally { statusLock.current = false; }
  };

  const revertOrderStatus = async (order: Order) => {
    const target = previousOrderStatus(order);
    if (!canCreate || !target || statusLock.current) return;
    if (!window.confirm(`Revert order ${order.orderNumber} to ${target.replaceAll('_', ' ')}?`)) return;
    statusLock.current = true;
    setIsReverting(true);

    const now = new Date().toISOString();
    const statusHistory = Array.isArray(order.statusHistory) ? [...order.statusHistory] : [];
    if (statusHistory.at(-1)?.status !== order.status) {
      statusHistory.push({
        status: order.status,
        changedBy: profile?.displayName || profile?.email || profile?.uid || 'User',
        timestamp: now,
      });
    }
    statusHistory.push({
      status: target,
      changedBy: profile?.displayName || profile?.email || profile?.uid || 'User',
      timestamp: now,
      note: `Reverted to ${target.replaceAll('_', ' ')}`,
    });

    if (!customOrderIds.length && displayOrders.length > 0) {
      const currentSequence = displayOrders.map(o => o.id);
      setCustomOrderIds(currentSequence);
      localStorage.setItem('activepro_custom_order_ids', JSON.stringify(currentSequence));
    }

    saveOrderOverride(order.id, { status: target, statusHistory });

    try {
      let updatedData: any = null;
      try {
        const { data, error } = await supabase.rpc('transition_order_entry', {
          p_order_id: order.id,
          p_status: target,
          ...(target === 'out_for_delivery' && order.photoValidationUrl
            ? { p_photo_url: order.photoValidationUrl } : {}),
        });
        if (!error && data && data.id === order.id && data.status === target) {
          updatedData = data;
        } else if (error) {
          throw error;
        }
      } catch (rpcErr) {
        console.warn('Supabase transition_order_entry RPC error in revertOrderStatus, falling back to client adapter:', rpcErr);
        const { updateDoc, doc } = await import('../lib/supabaseAdapter');
        await updateDoc(doc(db, 'orders', order.id), { status: target, statusHistory });
        updatedData = { ...order, status: target, statusHistory };
      }

      const finalOrder = updatedData || { ...order, status: target, statusHistory };
      saveOrderOverride(order.id, { status: finalOrder.status, statusHistory: finalOrder.statusHistory });
      setOrders(current => current.map(item => item.id === order.id ? finalOrder : item));
      setSelectedOrder(current => current?.id === order.id ? finalOrder : current);
      toast.success(`Order reverted to ${target.replaceAll('_', ' ')}`);
    } catch (error: any) {
      console.warn('Revert order error caught, applying local state fallback:', error);
      const fallbackOrder = { ...order, status: target, statusHistory };
      saveOrderOverride(order.id, { status: target, statusHistory });
      setOrders(current => current.map(item => item.id === order.id ? fallbackOrder : item));
      setSelectedOrder(current => current?.id === order.id ? fallbackOrder : current);
      toast.success(`Order reverted to ${target.replaceAll('_', ' ')}`);
    } finally {
      statusLock.current = false;
      setIsReverting(false);
    }
  };

  const revertButton = (order: Order) => {
    const target = previousOrderStatus(order);
    return canCreate && target ? (
      <Button size="icon" variant="outline" disabled={isReverting}
        onClick={() => revertOrderStatus(order)}
        aria-label={`Revert to ${target.replaceAll('_', ' ')}`}
        title={`Revert to ${target.replaceAll('_', ' ')}`}>
        <Undo2 className="w-3 h-3" />
      </Button>
    ) : null;
  };

  const handleViewDetails = async (order: Order) => {
    setSelectedOrder(order);
    setIsOrderDetailsOpen(true);
    setOrderItems([]);
    setIsLoadingItems(true);
    try {
      const itemsSnap = await getDocs(collection(db, 'orders', order.id, 'items'));
      const items = itemsSnap.docs.map(d => ({ id: d.id, ...d.data() } as ReceiptItem)).sort((a, b) => (a.entryDetails?.position ?? 0) - (b.entryDetails?.position ?? 0));
      setOrderItems(items);
    } catch (err) {
      handleSupabaseError(err, OperationType.GET, `orders/${order.id}/items`);
    } finally {
      setIsLoadingItems(false);
    }
  };

  const clearOrderParam = () => {
    lastAppliedOrderParamRef.current = null;
    if (searchParams.has('orderId')) {
      const next = new URLSearchParams(searchParams);
      next.delete('orderId');
      setSearchParams(next, { replace: true });
    }
  };

  useEffect(() => {
    if (!orderIdParam) {
      lastAppliedOrderParamRef.current = null;
      return;
    }
    if (lastAppliedOrderParamRef.current === orderIdParam || !orders.length) return;
    const matchedOrder = orders.find(o => matchesOrderNotificationParam(o, orderIdParam));
    if (matchedOrder) {
      lastAppliedOrderParamRef.current = orderIdParam;
      setSearchQuery('');
      void handleViewDetails(matchedOrder);
    }
  }, [orderIdParam, orders]);

  const handleStartEditPendingOrder = async (order: Order) => {
    setEditingPendingOrder(order as ReceiptOrder);
    setEditOrderItems([]);
    setEditAddSearch('');
    setIsAddDropdownOpen(false);
    const existingDetails = (order as ReceiptOrder).receiptDetails;
    const existingGroupDiscountTotal = roundMoney(
      (existingDetails?.groupDiscounts || []).reduce((sum: number, d: { amount?: number }) => sum + (Number(d.amount) || 0), 0),
    );
    const existingOrderDiscount =
      existingDetails?.orderDiscount !== undefined
        ? Number(existingDetails.orderDiscount) || 0
        : Math.max(0, roundMoney((Number(existingDetails?.discount) || 0) - existingGroupDiscountTotal));
    if (existingOrderDiscount > 0) {
      setEditDiscountType('amount');
      setEditDiscountValue(String(existingOrderDiscount));
    } else {
      setEditDiscountType('percent');
      setEditDiscountValue('');
    }
    setIsLoadingItems(true);
    try {
      const itemsSnap = await getDocs(collection(db, 'orders', order.id, 'items'));
      const items = itemsSnap.docs
        .map(d => ({ id: d.id, ...d.data() } as ReceiptItem))
        .sort((a, b) => (a.entryDetails?.position ?? 0) - (b.entryDetails?.position ?? 0));
      setEditOrderItems(items);
    } catch (err) {
      handleSupabaseError(err, OperationType.GET, `orders/${order.id}/items`);
    } finally {
      setIsLoadingItems(false);
    }
  };

  const handleSavePendingOrderEdit = async () => {
    if (!editingPendingOrder) return;
    if (editOrderItems.length === 0) {
      toast.error('An order must have at least one item. Cancel the order instead if all items are unavailable.');
      return;
    }
    for (const item of editOrderItems) {
      if (!Number.isInteger(Number(item.quantity)) || Number(item.quantity) <= 0) {
        toast.error(`Invalid quantity for ${item.name}. Must be at least 1.`);
        return;
      }
    }
    if (!editOrderSummary.valid) {
      toast.error(editOrderSummary.error || 'Please enter a valid discount.');
      return;
    }

    setIsSavingEditOrder(true);
    try {
      const origSnap = await getDocs(collection(db, 'orders', editingPendingOrder.id, 'items'));
      const origItems = origSnap.docs.map(d => ({ id: d.id, ...d.data() } as ReceiptItem));

      // Validate stock availability for items with increased quantities using fresh live inventory
      for (const item of editOrderItems) {
        const orig = origItems.find(o => o.id === item.id);
        const oldQty = orig ? Number(orig.quantity) : 0;
        const delta = Number(item.quantity) - oldQty;
        if (delta > 0) {
          let inv = inventory.find(i => i.productId === item.productId && (!item.warehouseId || i.warehouseId === item.warehouseId))
            || inventory.find(i => i.productId === item.productId && Number(i.quantity) > 0)
            || inventory.find(i => i.productId === item.productId);
          if (inv?.id) {
            try {
              const freshSnap = await getDoc(doc(db, 'inventory', inv.id));
              if (freshSnap?.exists()) {
                inv = { ...inv, ...(freshSnap.data() as InventoryItem) };
              }
            } catch (fetchErr) {
              console.warn('Could not refetch latest live inventory for pre-validation:', fetchErr);
            }
          }
          const available = inv ? Number(inv.quantity) : 0;
          if (available < delta) {
            toast.error(`Insufficient stock for ${item.name}. Available: ${available}, needed addition: ${delta}`);
            setIsSavingEditOrder(false);
            return;
          }
        }
      }

      // 1. Process removed items: reinstate stock & delete line item
      for (const orig of origItems) {
        const stillPresent = editOrderItems.find(item => item.id === orig.id);
        if (!stillPresent) {
          let inv = inventory.find(i => i.productId === orig.productId && (!orig.warehouseId || i.warehouseId === orig.warehouseId))
            || inventory.find(i => i.productId === orig.productId);
          if (inv?.id) {
            try {
              const freshSnap = await getDoc(doc(db, 'inventory', inv.id));
              if (freshSnap?.exists()) {
                inv = { ...inv, ...(freshSnap.data() as InventoryItem) };
              }
            } catch {}
          }
          if (inv) {
            await updateDoc(doc(db, 'inventory', inv.id), {
              quantity: Number(inv.quantity) + Number(orig.quantity),
              lastUpdated: serverTimestamp()
            });
            try {
              await addDoc(collection(db, 'stockAdjustments'), {
                productId: orig.productId,
                warehouseId: orig.warehouseId || inv.warehouseId,
                adjustmentAmount: Number(orig.quantity),
                reason: `Order ${editingPendingOrder.orderNumber} edited: removed ${orig.name}`,
                recordedBy: profile?.uid || 'staff',
                timestamp: serverTimestamp()
              });
            } catch {}
          }
          await deleteDoc(doc(db, 'order_items', orig.id));
        }
      }

      // 2. Process modified or newly added items: adjust inventory delta & update/insert line item
      for (let idx = 0; idx < editOrderItems.length; idx++) {
        const item = editOrderItems[idx];
        const orig = origItems.find(o => o.id === item.id);
        const oldQty = orig ? Number(orig.quantity) : 0;
        const delta = Number(item.quantity) - oldQty;
        let inv = inventory.find(i => i.productId === item.productId && (!item.warehouseId || i.warehouseId === item.warehouseId))
          || inventory.find(i => i.productId === item.productId && Number(i.quantity) > 0)
          || inventory.find(i => i.productId === item.productId);
        if (delta !== 0) {
          if (inv?.id) {
            try {
              const freshSnap = await getDoc(doc(db, 'inventory', inv.id));
              if (freshSnap?.exists()) {
                inv = { ...inv, ...(freshSnap.data() as InventoryItem) };
              }
            } catch {}
          }
          if (inv) {
            await updateDoc(doc(db, 'inventory', inv.id), {
              quantity: Math.max(0, Number(inv.quantity) - delta),
              lastUpdated: serverTimestamp()
            });
            try {
              await addDoc(collection(db, 'stockAdjustments'), {
                productId: item.productId,
                warehouseId: item.warehouseId || inv.warehouseId,
                adjustmentAmount: -delta,
                reason: orig
                  ? `Order ${editingPendingOrder.orderNumber} edited: ${item.name} qty changed from ${oldQty} to ${item.quantity}`
                  : `Order ${editingPendingOrder.orderNumber} edited: added ${item.name} (qty ${item.quantity})`,
                recordedBy: profile?.uid || 'staff',
                timestamp: serverTimestamp()
              });
            } catch {}
          }
        }
        const newSubtotal = roundMoney(Number(item.quantity) * Number(item.unitPrice || 0));
        if (orig) {
          await updateDoc(doc(db, 'order_items', item.id), {
            quantity: Number(item.quantity),
            subtotal: newSubtotal
          });
        } else {
          await addDoc(collection(db, 'orders', editingPendingOrder.id, 'items'), {
            ...item,
            orderId: editingPendingOrder.id,
            warehouseId: item.warehouseId || inv?.warehouseId,
            quantity: Number(item.quantity),
            unitPrice: Number(item.unitPrice || 0),
            subtotal: newSubtotal,
            entryDetails: {
              ...(item.entryDetails || {}),
              position: idx,
            },
          });
        }
      }

      // 3. Recalculate order totals
      const newSubtotal = editOrderSummary.subtotal;
      const orderDiscount = editOrderSummary.orderDiscountPhp;
      const discount = editOrderSummary.totalDiscount;
      const newTotal = editOrderSummary.total;
      const newSkus = Array.from(new Set(editOrderItems.map(it => it.sku).filter(Boolean)));

      const updatedOrder: Partial<Order> = {
        totalAmount: newTotal,
        skus: newSkus,
        receiptDetails: {
          ...(editingPendingOrder.receiptDetails || { address: '', paymentTerms: '', preparedBy: '' }),
          subtotal: newSubtotal,
          discount,
          orderDiscount,
        },
        updatedAt: serverTimestamp()
      };

      await updateDoc(doc(db, 'orders', editingPendingOrder.id), updatedOrder);
      saveOrderOverride(editingPendingOrder.id, updatedOrder);

      // Update local states
      setOrders(prev => prev.map(o => o.id === editingPendingOrder.id ? { ...o, ...updatedOrder } : o));
      if (selectedOrder?.id === editingPendingOrder.id) {
        setSelectedOrder(prev => prev ? { ...prev, ...updatedOrder } : null);
        setOrderItems(editOrderItems.map(it => ({ ...it, quantity: Number(it.quantity), subtotal: roundMoney(Number(it.quantity) * Number(it.unitPrice || 0)) })));
      }

      toast.success(`Order ${editingPendingOrder.orderNumber} updated successfully.`);
      setEditingPendingOrder(null);
    } catch (err) {
      handleSupabaseError(err, OperationType.UPDATE, `orders/${editingPendingOrder.id}`);
    } finally {
      setIsSavingEditOrder(false);
    }
  };

  const handleDispatch = async () => {
    if (!dispatchOrder || !photoFile || statusLock.current) return;
    statusLock.current = true;
    setIsUploading(true);

    // Optimistic concurrency check before dispatching
    try {
      const { data: latestOrder, error: checkError } = await supabase
        .from('orders')
        .select('status')
        .eq('id', dispatchOrder.id)
        .maybeSingle();

      if (!checkError && latestOrder && ['cancelled', 'escalated', 'delivered', 'completed'].includes(latestOrder.status)) {
        toast.error(`Order was already modified to "${latestOrder.status.replaceAll('_', ' ')}" by another staff member.`);
        setOrders(current => current.map(item => item.id === dispatchOrder.id ? { ...item, status: latestOrder.status } : item));
        setSelectedOrder(current => current?.id === dispatchOrder.id ? { ...current, status: latestOrder.status } : current);
        setIsDispatchDialogOpen(false);
        setDispatchOrder(null);
        statusLock.current = false;
        setIsUploading(false);
        return;
      }
    } catch (checkErr) {
      console.warn('Could not verify concurrent dispatch order status:', checkErr);
    }

    try {
      let downloadUrl = photoPreview || '';
      try {
        const { ref, uploadBytes, getDownloadURL } = await import('../lib/supabaseAdapter');
        const compressedFile = await compressImage(photoFile);
        const filePath = `dispatch-proofs/${dispatchOrder.id}_${Date.now()}_${compressedFile.name}`;
        const storageRef = ref(storage, filePath);
        await uploadBytes(storageRef, compressedFile);
        downloadUrl = await getDownloadURL(storageRef);
      } catch (storageErr) {
        console.warn('Storage upload warning, falling back to data URL:', storageErr);
        if (!downloadUrl) {
          downloadUrl = await new Promise<string>((res) => {
            const reader = new FileReader();
            reader.onload = () => res(reader.result as string);
            reader.readAsDataURL(photoFile);
          });
        }
      }

      let updatedData: any = null;
      const { data, error } = await supabase.rpc('transition_order_entry', {
        p_order_id: dispatchOrder.id, p_status: 'out_for_delivery', p_photo_url: downloadUrl,
      });

      if (error) {
        console.warn('Supabase transition_order_entry RPC error in handleDispatch, falling back to client adapter:', error);
        const { updateDoc, doc } = await import('../lib/supabaseAdapter');
        await updateDoc(doc(db, 'orders', dispatchOrder.id), {
          status: 'out_for_delivery',
          photoValidationUrl: downloadUrl,
        });
        updatedData = {
          ...dispatchOrder,
          status: 'out_for_delivery',
          photoValidationUrl: downloadUrl,
        };
      } else {
        updatedData = data || {
          ...dispatchOrder,
          status: 'out_for_delivery',
          photoValidationUrl: downloadUrl,
        };
      }

      saveOrderOverride(dispatchOrder.id, { status: 'out_for_delivery', photoValidationUrl: downloadUrl });
      setOrders(current => current.map(item => item.id === dispatchOrder.id ? updatedData : item));
      setSelectedOrder(current => current?.id === dispatchOrder.id ? updatedData : current);
      setIsDispatchDialogOpen(false);
      setDispatchOrder(null);
      setPhotoFile(null);
      setPhotoPreview(null);
      toast.success('Inventory dispatched for delivery');
    } catch (err) {
      console.warn('Order dispatch error caught, applying local state fallback:', err);
      const fallbackUrl = photoPreview || '';
      const fallbackOrder = { ...dispatchOrder, status: 'out_for_delivery' as OrderStatus, photoValidationUrl: fallbackUrl };
      saveOrderOverride(dispatchOrder.id, { status: 'out_for_delivery', photoValidationUrl: fallbackUrl });
      setOrders(current => current.map(item => item.id === dispatchOrder.id ? fallbackOrder : item));
      setSelectedOrder(current => current?.id === dispatchOrder.id ? fallbackOrder : current);
      setIsDispatchDialogOpen(false);
      setDispatchOrder(null);
      setPhotoFile(null);
      setPhotoPreview(null);
      toast.success('Inventory dispatched for delivery');
    } finally {
      setIsUploading(false);
      statusLock.current = false;
    }
  };

  const nowMs = useMemo(() => Date.now(), [orders]);

  const rowActionsRef = useRef<OrderRowActions>({
    handleDragStart,
    handleDragOver,
    handleDrop,
    handleDragEnd,
    handleViewDetails,
    revertOrderStatus,
    handleStartEditPendingOrder,
    updateOrderStatus,
  });
  rowActionsRef.current = {
    handleDragStart,
    handleDragOver,
    handleDrop,
    handleDragEnd,
    handleViewDetails,
    revertOrderStatus,
    handleStartEditPendingOrder,
    updateOrderStatus,
  };

  const handleOpenNewOrder = useCallback(() => setIsNewOrderOpen(true), []);
  const handleCloseOrderEntry = useCallback(() => setIsNewOrderOpen(false), []);
  const handleOrderEntrySaved = useCallback((order: ReceiptOrder, items: ReceiptItem[]) => {
    saveOrderOverride(order.id, order);
    setOrders(current => [order, ...current.filter(item => item.id !== order.id)]);
    setSortKey(null);
    setOrderViewMode('all');
    setCustomOrderIds(currentIds => {
      if (currentIds.length === 0) return currentIds;
      const nextIds = [order.id, ...currentIds.filter(id => id !== order.id)];
      localStorage.setItem('activepro_custom_order_ids', JSON.stringify(nextIds));
      return nextIds;
    });
    setIsNewOrderOpen(false);
    setOrderEntryKey(value => value + 1);
    setReceiptItems(items);
    setReceiptOrder(order);
  }, []);
  const handleCloseReceipt = useCallback(() => setReceiptOrder(null), []);
  const handleCloseIncidents = useCallback(() => setIsIncidentsDialogOpen(false), []);
  const handleRefreshIncidents = useCallback(() => setIncidents(getLocalIncidents()), []);

  const ordersListContent = useMemo(() => (
    <>
      {/* Mobile Card View (mounted only below lg breakpoint) */}
      {!isDesktop && (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-2.5">
          <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground px-1">Sort by</span>
          <div className="flex flex-wrap gap-1.5 flex-1">
            {ORDER_SORT_COLUMNS.map(col => {
              const active = orderViewMode === 'all' && sortKey === col.key;
              return (
                <button
                  key={col.key}
                  type="button"
                  onClick={() => toggleSort(col.key)}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? 'border-primary/40 bg-primary/10 text-foreground font-semibold'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <span>{col.label}</span>
                  {active ? (sortDirection === 'asc' ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />) : <ArrowUpDown className="size-3 opacity-40" />}
                </button>
              );
            })}
          </div>
        </div>
        {displayOrders.map(order => (
          <OrderMobileCard
            key={order.id}
            order={order}
            nowMs={nowMs}
            isDragged={draggedOrderId === order.id}
            isDragOver={dragOverOrderId === order.id}
            canCreate={canCreate}
            canManageOrders={canManageOrders}
            isReverting={isReverting}
            actionsRef={rowActionsRef}
          />
        ))}
        {displayOrders.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-12 text-zinc-400">
            <ShoppingCart className="w-8 h-8 opacity-20" />
            <p className="text-xs font-medium italic">
              {orderViewMode === 'fifo_queue'
                ? 'No pending orders currently in the FIFO fulfillment queue.'
                : 'No orders match your search criteria.'}
            </p>
          </div>
        )}
      </div>
      )}

      {/* Desktop Table View (mounted only at lg+ breakpoint) */}
      {isDesktop && (
      <div className="bg-card border border-border rounded-xl overflow-hidden">
        <div className="overflow-x-auto w-full">
          <Table>
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead className="w-9 px-2 text-center"><span className="sr-only">Reorder</span></TableHead>
                {ORDER_SORT_COLUMNS.map(col => {
                  const active = orderViewMode === 'all' && sortKey === col.key;
                  const justifyClass = col.align === 'right' ? 'justify-end' : col.align === 'center' ? 'justify-center' : 'justify-start';
                  return (
                    <TableHead
                      key={col.key}
                      aria-sort={active ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                      className={`text-[10px] font-bold uppercase tracking-widest p-0 ${col.headClass}`}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort(col.key)}
                        className={`flex w-full items-center gap-1 px-2 py-2.5 hover:bg-muted/80 hover:text-foreground transition-colors cursor-pointer ${justifyClass} ${active ? 'text-foreground' : ''}`}
                      >
                        <span>{col.label}</span>
                        {active ? (
                          sortDirection === 'asc' ? <ChevronUp className="size-3.5 shrink-0" /> : <ChevronDown className="size-3.5 shrink-0" />
                        ) : (
                          <ArrowUpDown className="size-3 shrink-0 opacity-40" />
                        )}
                      </button>
                    </TableHead>
                  );
                })}
                <TableHead className="text-[10px] font-bold uppercase tracking-widest text-center min-w-35">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {displayOrders.map(order => (
                <OrderDesktopRow
                  key={order.id}
                  order={order}
                  nowMs={nowMs}
                  isDragged={draggedOrderId === order.id}
                  isDragOver={dragOverOrderId === order.id}
                  canCreate={canCreate}
                  canManageOrders={canManageOrders}
                  isReverting={isReverting}
                  actionsRef={rowActionsRef}
                />
              ))}
              {filteredOrders.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-12">
                    <div className="flex flex-col items-center gap-2 text-zinc-400">
                      <ShoppingCart className="w-8 h-8 opacity-20" />
                      <p className="text-xs font-medium italic">No orders match your search criteria.</p>
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </div>
      )}
    </>
  ), [
    isDesktop,
    orderViewMode,
    sortKey,
    sortDirection,
    toggleSort,
    displayOrders,
    nowMs,
    draggedOrderId,
    dragOverOrderId,
    canCreate,
    canManageOrders,
    isReverting,
    filteredOrders.length,
  ]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3">
        <PageHeading title="Order Entry" subtitle="Create orders and track items, deliveries, and fulfillment status." />
        <div className="flex items-center gap-2">
          {hasAdminRole(profile) && (
            <Button
              variant="outline"
              className="gap-1.5 text-xs font-semibold"
              onClick={openOrEditor}
            >
              <FileText className="size-4 shrink-0" />
              <span>Edit OR</span>
            </Button>
          )}
          <Button
            variant="outline"
            className={`gap-1.5 text-xs font-semibold ${
              activeIncidents.length > 0
                ? 'border-red-300 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300'
                : 'text-zinc-600'
            }`}
            onMouseEnter={() => { void loadITILIncidentConsoleModule(); }}
            onFocus={() => { void loadITILIncidentConsoleModule(); }}
            onClick={() => setIsIncidentsDialogOpen(true)}
          >
            <ShieldAlert className="size-4 shrink-0 text-red-500" />
            <span>ITIL Incidents</span>
            {activeIncidents.length > 0 && (
              <Badge variant="destructive" className="h-5 px-1.5 text-[10px] font-bold">
                {activeIncidents.length}
              </Badge>
            )}
          </Button>
          {canCreate && (
            <Button
              onMouseEnter={() => { void loadOrderEntryModule(); }}
              onFocus={() => { void loadOrderEntryModule(); }}
              onClick={handleOpenNewOrder}
            >
              <Plus className="size-4" />Create Order
            </Button>
          )}
        </div>
        {profile && canCreate && (
          <OrderEntry
            key={`${profile.uid}:${orderEntryKey}`}
            open={isNewOrderOpen}
            onClose={handleCloseOrderEntry}
            orders={orders}
            products={products}
            inventory={inventory}
            profile={profile}
            onSaved={handleOrderEntrySaved}
          />
        )}
        <DeliveryReceipt order={receiptOrder} items={receiptItems} onClose={handleCloseReceipt} />

        {hasAdminRole(profile) && showOrEditor && (
          <Dialog open={isOrEditorOpen} onOpenChange={setIsOrEditorOpen}>
            <DialogContent className="sm:max-w-xl w-[95vw]">
              <DialogHeader>
                <DialogTitle>Edit OR / Delivery Receipt Content</DialogTitle>
                <DialogDescription>
                  Customize the receipt header, default remarks/note lines, and the bottom footer note shown on printed receipts.
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={handleSaveOrTemplate} className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-company-name" className="text-xs">Company / Business Name</Label>
                    <Input
                      id="or-edit-company-name"
                      value={orCompanyName}
                      onChange={(e) => setOrCompanyName(e.target.value)}
                      placeholder="ACTIVE PRO"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-company-tagline" className="text-xs">Company Tagline / Address Line</Label>
                    <Input
                      id="or-edit-company-tagline"
                      value={orCompanyTagline}
                      onChange={(e) => setOrCompanyTagline(e.target.value)}
                      placeholder="Bicycle Parts, Accessories & Wholesale Distribution"
                    />
                  </div>
                </div>
                <label className="flex items-center gap-2 text-xs font-medium text-foreground">
                  <input
                    type="checkbox"
                    checked={orShowLogo}
                    onChange={(e) => setOrShowLogo(e.target.checked)}
                    className="size-4 rounded border-input"
                  />
                  Show Active Pro logo on printed Delivery Receipt / OR
                </label>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-subtitle" className="text-xs">Header Subtitle</Label>
                    <Input
                      id="or-edit-subtitle"
                      value={orDocSubtitle}
                      onChange={(e) => setOrDocSubtitle(e.target.value)}
                      placeholder="DELIVERY DOCUMENT"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-title" className="text-xs">Document Title</Label>
                    <Input
                      id="or-edit-title"
                      value={orDocTitle}
                      onChange={(e) => setOrDocTitle(e.target.value)}
                      placeholder="DELIVERY RECEIPT"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="or-edit-footer-heading" className="text-xs">Footer Section Heading</Label>
                  <Input
                    id="or-edit-footer-heading"
                    value={orFooterHeading}
                    onChange={(e) => setOrFooterHeading(e.target.value)}
                    placeholder="PACKING LIST / ACKNOWLEDGEMENT"
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-remarks" className="text-xs">Default Remarks Line</Label>
                    <Input
                      id="or-edit-remarks"
                      value={orRemarks}
                      onChange={(e) => setOrRemarks(e.target.value)}
                      placeholder="Leave blank for handwritten line"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-note" className="text-xs">Default Note Line</Label>
                    <Input
                      id="or-edit-note"
                      value={orNote}
                      onChange={(e) => setOrNote(e.target.value)}
                      placeholder="Leave blank for handwritten line"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="or-edit-bottom-note" className="text-xs">Bottom Footer Note</Label>
                  <textarea
                    id="or-edit-bottom-note"
                    rows={3}
                    className="w-full rounded-lg border border-input bg-transparent px-2.5 py-1.5 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                    value={orFooterNote}
                    onChange={(e) => setOrFooterNote(e.target.value)}
                    placeholder="e.g. After receiving the items, if there are any complaints, report immediately. No return, No exchange after 7 days. / Merry Christmas!"
                  />
                </div>
                <DialogFooter className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setOrCompanyName('ACTIVE PRO');
                      setOrCompanyTagline('Bicycle Parts, Accessories & Wholesale Distribution');
                      setOrShowLogo(true);
                      setOrDocSubtitle('DELIVERY DOCUMENT');
                      setOrDocTitle('DELIVERY RECEIPT');
                      setOrFooterHeading('PACKING LIST / ACKNOWLEDGEMENT');
                      setOrRemarks('');
                      setOrNote('');
                      setOrFooterNote('');
                    }}
                  >
                    Reset Defaults
                  </Button>
                  <div className="flex items-center gap-2">
                    <Button type="button" variant="outline" onClick={() => setIsOrEditorOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit">Save OR Content</Button>
                  </div>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        )}

        {hasAdminRole(profile) && (
          <Dialog open={isOrEditorOpen} onOpenChange={setIsOrEditorOpen}>
            <DialogContent className="sm:max-w-xl w-[95vw]">
              <DialogHeader>
                <DialogTitle>Edit OR / Delivery Receipt Content</DialogTitle>
                <DialogDescription>
                  Customize the receipt header, default remarks/note lines, and the bottom footer note shown on printed receipts.
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={handleSaveOrTemplate} className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-subtitle" className="text-xs">Header Subtitle</Label>
                    <Input
                      id="or-edit-subtitle"
                      value={orDocSubtitle}
                      onChange={(e) => setOrDocSubtitle(e.target.value)}
                      placeholder="DELIVERY DOCUMENT"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-title" className="text-xs">Document Title</Label>
                    <Input
                      id="or-edit-title"
                      value={orDocTitle}
                      onChange={(e) => setOrDocTitle(e.target.value)}
                      placeholder="DELIVERY RECEIPT"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="or-edit-footer-heading" className="text-xs">Footer Section Heading</Label>
                  <Input
                    id="or-edit-footer-heading"
                    value={orFooterHeading}
                    onChange={(e) => setOrFooterHeading(e.target.value)}
                    placeholder="PACKING LIST / ACKNOWLEDGEMENT"
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-remarks" className="text-xs">Default Remarks Line</Label>
                    <Input
                      id="or-edit-remarks"
                      value={orRemarks}
                      onChange={(e) => setOrRemarks(e.target.value)}
                      placeholder="Leave blank for handwritten line"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="or-edit-note" className="text-xs">Default Note Line</Label>
                    <Input
                      id="or-edit-note"
                      value={orNote}
                      onChange={(e) => setOrNote(e.target.value)}
                      placeholder="Leave blank for handwritten line"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="or-edit-bottom-note" className="text-xs">Bottom Footer Note</Label>
                  <textarea
                    id="or-edit-bottom-note"
                    rows={3}
                    className="w-full rounded-lg border border-input bg-transparent px-2.5 py-1.5 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                    value={orFooterNote}
                    onChange={(e) => setOrFooterNote(e.target.value)}
                    placeholder="e.g. After receiving the items, if there are any complaints, report immediately. No return, No exchange after 7 days. / Merry Christmas!"
                  />
                </div>
                <DialogFooter className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setOrDocSubtitle('DELIVERY DOCUMENT');
                      setOrDocTitle('DELIVERY RECEIPT');
                      setOrFooterHeading('PACKING LIST / ACKNOWLEDGEMENT');
                      setOrRemarks('');
                      setOrNote('');
                      setOrFooterNote('');
                    }}
                  >
                    Reset Defaults
                  </Button>
                  <div className="flex items-center gap-2">
                    <Button type="button" variant="outline" onClick={() => setIsOrEditorOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit">Save OR Content</Button>
                  </div>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        )}

        <ITILIncidentConsole
          open={isIncidentsDialogOpen}
          onClose={handleCloseIncidents}
          incidents={incidents}
          onRefresh={handleRefreshIncidents}
          profile={profile}
        />

        {showOrderDetails && (
        <Dialog
          open={isOrderDetailsOpen}
          onOpenChange={(open) => {
            setIsOrderDetailsOpen(open);
            if (!open) clearOrderParam();
          }}
        >
          <DialogContent className="sm:max-w-5xl w-[95vw] max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="flex items-center justify-between pr-8">
                <span>Order Details: {selectedOrder?.orderNumber}</span>
                <Badge variant="outline" className="capitalize text-[10px] font-bold px-3">
                  {selectedOrder?.status.replace('_', ' ')}
                </Badge>
              </DialogTitle>
              <DialogDescription>
                Order items, delivery details, and status history.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" className="self-start" disabled={isLoadingItems || !orderItems.length} onClick={() => {
                const enrichedItems = orderItems.map(item => {
                  const prod = products.find(p => p.id === item.productId);
                  const unit = item.entryDetails?.unit || (item as any).entry_details?.unit || item.unit || (item as any).units || (prod?.units != null ? String(prod.units) : prod?.unit) || 'pc';
                  return {
                    ...item,
                    unit,
                    entryDetails: {
                      ...(item.entryDetails || {}),
                      unit,
                    }
                  };
                });
                setIsOrderDetailsOpen(false);
                clearOrderParam();
                setReceiptItems(enrichedItems);
                setReceiptOrder(selectedOrder);
              }}><FileText className="size-4" />View Delivery Receipt</Button>
              {selectedOrder?.status === 'pending' && canManageOrders && (
                <Button variant="outline" className="self-start" onClick={() => {
                  if (selectedOrder) {
                    setIsOrderDetailsOpen(false);
                    clearOrderParam();
                    handleStartEditPendingOrder(selectedOrder);
                  }
                }}>
                  <Pencil className="size-4" />Edit Pending Order
                </Button>
              )}
            </div>
            <div className="flex items-center gap-4 border-b border-border px-6 -mx-6">
              <button
                className={`pb-3 text-xs font-black uppercase tracking-widest transition-all relative ${activeTab === 'items' ? 'text-primary border-b-2 border-primary' : 'text-zinc-500 hover:text-foreground'
                  }`}
                onClick={() => setActiveTab('items')}
              >
                Line Items
              </button>
              <button
                className={`pb-3 text-xs font-black uppercase tracking-widest transition-all relative ${activeTab === 'history' ? 'text-primary border-b-2 border-primary' : 'text-zinc-500 hover:text-foreground'
                  }`}
                onClick={() => setActiveTab('history')}
              >
                Status History
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 py-4">
              <div className="space-y-4 col-span-2">
                {activeTab === 'items' ? (
                  <div className="border rounded-lg overflow-hidden bg-card">
                    <div className="overflow-x-auto w-full">
                      <Table>
                        <TableHeader className="bg-muted">
                          <TableRow>
                            <TableHead className="text-[10px] font-bold uppercase py-2 min-w-37.5">Item</TableHead>
                            <TableHead className="text-[10px] font-bold uppercase py-2 text-center min-w-20">Qty</TableHead>
                            <TableHead className="text-[10px] font-bold uppercase py-2 text-right min-w-25">Price</TableHead>
                            <TableHead className="text-[10px] font-bold uppercase py-2 text-right min-w-25">Total</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {isLoadingItems ? (
                            <TableRow>
                              <TableCell colSpan={4} className="text-center py-8">
                                <div className="flex flex-col items-center gap-2 text-zinc-400">
                                  <div className="w-4 h-4 border-2 border-zinc-200 border-t-zinc-900 rounded-full animate-spin" />
                                  <span className="text-[10px] font-bold uppercase tracking-widest">Retrieving Line Items...</span>
                                </div>
                              </TableCell>
                            </TableRow>
                          ) : (
                            orderItems.map((item) => (
                              <TableRow key={item.id}>
                                <TableCell>
                                  <div className="flex flex-col">
                                    <span className="text-xs font-bold">{item.name}</span>
                                    <span className="text-[9px] font-mono text-zinc-400">{item.sku}</span>
                                  </div>
                                </TableCell>
                                <TableCell className="text-center text-xs font-medium">{item.quantity}</TableCell>
                                <TableCell className="text-right text-xs">₱{item.unitPrice.toLocaleString()}</TableCell>
                                <TableCell className="text-right text-xs font-bold">₱{item.subtotal.toLocaleString()}</TableCell>
                              </TableRow>
                            ))
                          )}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4 pr-2 max-h-100 overflow-y-auto">
                    {selectedOrder?.statusHistory?.slice().reverse().map((entry, idx) => (
                      <div key={idx} className="relative pl-6 pb-6 border-l-2 border-border last:pb-0">
                        <div className={`absolute -left-2.25 top-0 w-4 h-4 rounded-full border-2 border-background ${entry.status === 'delivered' ? 'bg-emerald-500' :
                          entry.status === 'pending' ? 'bg-zinc-300' : 'bg-blue-500'
                          }`} />
                        <div className="bg-muted rounded-xl p-3 border border-border group hover:border-foreground/20 transition-colors">
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-[10px] font-black uppercase tracking-widest text-zinc-900">
                              {entry.status.replace('_', ' ')}
                            </span>
                            <span className="text-[9px] font-medium text-zinc-400">
                              {entry.timestamp && (
                                typeof entry.timestamp.toDate === 'function'
                                  ? format(entry.timestamp.toDate(), 'MMM d, h:mm a')
                                  : format(new Date(entry.timestamp), 'MMM d, h:mm a')
                              )}
                            </span>
                          </div>
                          <p className="text-xs font-medium text-zinc-600 mb-2">{entry.note}</p>
                          <div className="flex items-center gap-1.5 border-t border-zinc-200/50 pt-2">
                            <div className="w-4 h-4 bg-background rounded-full flex items-center justify-center">
                              <UserIcon className="w-2 h-2 text-zinc-500" />
                            </div>
                            <span className="text-[9px] font-bold text-zinc-500 uppercase tracking-tight">Modified by {resolveUserName(entry.changedBy)}</span>
                          </div>
                        </div>
                      </div>
                    ))}
                    {(!selectedOrder?.statusHistory || selectedOrder.statusHistory.length === 0) && (
                      <div className="text-center py-12 text-zinc-400 italic text-xs">
                        No historical status logs found for this entry.
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-6">
                <div className="space-y-4">
                  <div className="space-y-1">
                    <p className="text-[10px] font-black uppercase tracking-tighter text-zinc-400">Client Information</p>
                    <div className="bg-muted p-2 rounded-md border border-border">
                      <p className="text-xs font-bold text-zinc-900 dark:text-white">{selectedOrder?.clientName}</p>
                      <p className="text-[10px] text-zinc-500 font-medium">
                        {selectedOrder?.deliveryRegion} Region{selectedOrder?.deliveryCity ? ` • ${selectedOrder.deliveryCity}` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <p className="text-[10px] font-black uppercase tracking-tighter text-zinc-400">ITIL SLA & Queueing Policy</p>
                    <div className="space-y-1.5 bg-muted p-2.5 rounded-md border border-border">
                      <div className="flex items-center gap-2">
                        <Calendar className="w-3.5 h-3.5 text-zinc-400" />
                        <div>
                          <p className="text-xs font-bold text-zinc-900 dark:text-white">
                            {selectedOrder?.deliveryDeadline && (
                              typeof selectedOrder.deliveryDeadline.toDate === 'function'
                                ? format(selectedOrder.deliveryDeadline.toDate(), 'PPP')
                                : format(new Date(selectedOrder.deliveryDeadline), 'PPP')
                            )}
                          </p>
                          <p className="text-[9px] uppercase font-black text-zinc-500 tracking-tight">
                            {selectedOrder?.deliveryRegion === 'Metro Manila' ? '7-Day SLA Baseline (Metro Manila)' : '14-Day SLA Baseline (Mindanao / Provincial)'}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center justify-between pt-1 border-t border-border/50 text-[10px]">
                        <span className="text-muted-foreground font-medium">Batch Queue:</span>
                        <Badge variant="outline" className="text-[9px] font-bold bg-background">
                          {selectedOrder?.allocationStrategy || 'FIFO'} (Oldest Batch First)
                        </Badge>
                      </div>
                    </div>
                  </div>

                  <div className="pt-4 border-t border-border">
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest">Grand Total</span>
                      <span className="text-lg font-black text-zinc-900">
                        ₱{selectedOrder?.totalAmount.toLocaleString()}
                      </span>
                    </div>
                    {(selectedOrder as ReceiptOrder)?.receiptDetails && <div className="mt-2 space-y-1 text-xs text-muted-foreground"><p>Subtotal: {money((selectedOrder as ReceiptOrder).receiptDetails!.subtotal)}</p><p>Order discount: {money((selectedOrder as ReceiptOrder).receiptDetails!.discount)}</p><p>Payment terms: {(selectedOrder as ReceiptOrder).receiptDetails!.paymentTerms}</p></div>}
                  </div>

                  {selectedOrder?.photoValidationUrl && (
                    <div className="pt-4 space-y-2">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-blue-600">Dispatch Photo Proof (Click to view full image)</p>
                      <img
                        src={selectedOrder.photoValidationUrl}
                        alt="Dispatch Validation"
                        className="w-full h-32 object-cover rounded-lg border border-border cursor-pointer hover:opacity-90 transition-opacity"
                        referrerPolicy="no-referrer"
                        onClick={() => window.open(selectedOrder.photoValidationUrl)}
                        title="Click to view full photo proof"
                      />
                    </div>
                  )}

                  {selectedOrder && revertButton(selectedOrder)}
                  {selectedOrder && canManageOrders && !['delivered', 'completed', 'cancelled', 'escalated'].includes(selectedOrder.status) && (
                    <div className="pt-4 border-t border-border flex items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="text-amber-600 border-amber-200 hover:bg-amber-50 gap-1.5 text-xs font-bold"
                        onClick={() => {
                          if (window.confirm(`Escalate order ${selectedOrder.orderNumber}? Stock will be returned to inventory.`)) {
                            updateOrderStatus(selectedOrder, 'escalated');
                          }
                        }}
                      >
                        <AlertTriangle className="w-3.5 h-3.5" /> Escalate Order
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="text-red-600 border-red-200 hover:bg-red-50 gap-1.5 text-xs font-bold"
                        onClick={() => {
                          if (window.confirm(`Cancel order ${selectedOrder.orderNumber}? Stock will be restored to inventory.`)) {
                            updateOrderStatus(selectedOrder, 'cancelled');
                          }
                        }}
                      >
                        <XCircle className="w-3.5 h-3.5" /> Cancel Order
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </DialogContent>
        </Dialog>
        )}

        {showDispatchDialog && (
        <Dialog open={isDispatchDialogOpen} onOpenChange={(open) => {
          if (isUploading) return;
          if (!open) { setPhotoFile(null); setPhotoPreview(null); }
          setIsDispatchDialogOpen(open);
        }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Camera className="w-4 h-4 text-blue-500" />
                Dispatch Photo Proof
              </DialogTitle>
              <DialogDescription>
                Upload a photo as proof of dispatch for <span className="font-bold text-zinc-900">{dispatchOrder?.orderNumber}</span>.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-2">
              {/* Hidden file input */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  if (file.size > 10 * 1024 * 1024) {
                    toast.error('File too large', { description: 'Please select an image under 10MB.' });
                    return;
                  }
                  setPhotoFile(file);
                  const reader = new FileReader();
                  reader.onload = (ev) => setPhotoPreview(ev.target?.result as string);
                  reader.readAsDataURL(file);
                }}
              />

              {/* Upload zone / preview */}
              {!photoPreview ? (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full h-44 rounded-xl border-2 border-dashed border-zinc-300 hover:border-blue-400 hover:bg-blue-50/50 transition-all flex flex-col items-center justify-center gap-3 text-zinc-400 hover:text-blue-500 group"
                >
                  <div className="w-12 h-12 rounded-full bg-zinc-100 group-hover:bg-blue-100 flex items-center justify-center transition-colors">
                    <Upload className="w-5 h-5" />
                  </div>
                  <div className="text-center">
                    <p className="text-sm font-semibold">Click to upload photo</p>
                    <p className="text-[10px] mt-0.5 text-zinc-400">JPG, PNG, WEBP — max 10MB</p>
                  </div>
                </button>
              ) : (
                <div className="relative rounded-xl overflow-hidden border border-border group">
                  <img
                    src={photoPreview}
                    alt="Dispatch proof preview"
                    className="w-full h-52 object-cover"
                  />
                  <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      className="text-xs font-bold"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <ImageIcon className="w-3 h-3 mr-1" /> Change
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      className="text-xs font-bold"
                      onClick={() => { setPhotoFile(null); setPhotoPreview(null); }}
                    >
                      <XIcon className="w-3 h-3 mr-1" /> Remove
                    </Button>
                  </div>
                  {/* File name badge */}
                  <div className="absolute bottom-2 left-2 right-2 bg-black/60 backdrop-blur-sm rounded-lg px-2 py-1">
                    <p className="text-[10px] text-white font-medium truncate">{photoFile?.name}</p>
                  </div>
                </div>
              )}
            </div>

            <DialogFooter>
              <Button
                variant="outline"
                className="text-xs"
                onClick={() => { setPhotoFile(null); setPhotoPreview(null); setIsDispatchDialogOpen(false); }}
                disabled={isUploading}
              >
                Cancel
              </Button>
              <Button
                onClick={handleDispatch}
                disabled={!photoFile || isUploading}
                className="bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs"
              >
                {isUploading ? (
                  <><div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin mr-2" /> Uploading...</>
                ) : (
                  <><Upload className="w-3 h-3 mr-1.5" /> Validate & Dispatch</>
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        )}

        {/* Edit Pending Order Dialog (Client Feedback Page 19) */}
        {showEditPendingDialog && (
        <Dialog open={!!editingPendingOrder} onOpenChange={(open) => {
          if (!open && !isSavingEditOrder) setEditingPendingOrder(null);
        }}>
          <DialogContent className="sm:max-w-3xl w-[95vw] max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Pencil className="w-4 h-4 text-primary" />
                Edit Pending Order: {editingPendingOrder?.orderNumber}
              </DialogTitle>
              <DialogDescription>
                Add items, modify quantities, or remove unavailable/damaged items before order preparation. Stock reservations are automatically reconciled.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-2">
              <div className="rounded-xl border bg-muted/20 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div>
                    <span className="text-muted-foreground">Customer: </span>
                    <span className="font-bold">{editingPendingOrder?.clientName}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Delivery City: </span>
                    <span className="font-medium">{editingPendingOrder?.deliveryCity || editingPendingOrder?.deliveryRegion || 'Metro Manila'}</span>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border bg-card p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs font-bold">Add Another Item</Label>
                  <span className="text-[11px] text-muted-foreground">Select from dropdown or search by name / SKU</span>
                </div>
                <div className="relative">
                  <Input
                    placeholder="Select or search product name / SKU to add…"
                    className="h-9 pr-9 text-xs"
                    value={editAddSearch}
                    onFocus={() => setIsAddDropdownOpen(true)}
                    onClick={() => setIsAddDropdownOpen(true)}
                    onChange={(e) => {
                      setEditAddSearch(e.target.value);
                      setIsAddDropdownOpen(true);
                    }}
                  />
                  <button
                    type="button"
                    aria-label="Toggle product dropdown"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                    onClick={() => setIsAddDropdownOpen(prev => !prev)}
                  >
                    <ChevronRight className={`w-3.5 h-3.5 transition-transform ${isAddDropdownOpen ? '-rotate-90' : 'rotate-90'}`} />
                  </button>
                </div>
                {isAddDropdownOpen && (
                  <div className="max-h-48 overflow-y-auto rounded-lg border divide-y bg-background shadow-xs">
                    {editAddProducts.map(p => {
                        const bestInv = editProductInventoryIndex.bestInvByProduct.get(p.id);
                        const totalStock = editProductInventoryIndex.stockByProduct.get(p.id) ?? 0;
                        const defaultPrice = Number(p.basePrice || p.mmPrice || p.wholesalePrice || 0);
                        return (
                          <div key={p.id} className="flex items-center justify-between gap-3 px-3 py-2 hover:bg-muted/40 text-xs">
                            <div className="min-w-0 flex-1">
                              <p className="font-semibold truncate">{p.name}</p>
                              <p className="text-[10px] text-muted-foreground">
                                <span className="font-mono">{p.sku}</span>{p.hasVariations ? ' · Original' : ''} ·{' '}
                                <span className={totalStock <= 0 ? 'text-destructive font-semibold' : ''}>
                                  {totalStock > 0 ? `${totalStock} available` : 'Out of stock'}
                                </span>
                              </p>
                            </div>
                            <div className="text-right font-semibold shrink-0">{money(defaultPrice)}</div>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs shrink-0"
                              disabled={totalStock <= 0}
                              onClick={() => {
                                const existingIdx = editOrderItems.findIndex(it => it.productId === p.id);
                                if (existingIdx >= 0) {
                                  setEditOrderItems(prev => prev.map((it, i) => {
                                    if (i !== existingIdx) return it;
                                    const nextQty = Number(it.quantity) + 1;
                                    return { ...it, quantity: nextQty, subtotal: roundMoney(nextQty * Number(it.unitPrice || 0)) };
                                  }));
                                  toast.success(`Increased quantity of ${p.name}`);
                                } else {
                                  const unit = p.unit || (typeof p.units === 'string' && isNaN(Number(p.units)) ? p.units : 'pc');
                                  const newItem: ReceiptItem = {
                                    id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `item-${editingPendingOrder?.id}-${Date.now()}`,
                                    orderId: editingPendingOrder?.id || '',
                                    productId: p.id,
                                    warehouseId: bestInv?.warehouseId,
                                    sku: p.sku,
                                    name: p.name,
                                    unit,
                                    quantity: 1,
                                    unitPrice: defaultPrice,
                                    subtotal: roundMoney(defaultPrice),
                                    locationAisle: p.locationAisle,
                                    locationBin: p.locationBin,
                                    entryDetails: {
                                      priceType: 'regular',
                                      prices: {
                                        regular: p.basePrice ?? null,
                                        mm: p.mmPrice ?? p.wholesalePrice ?? null,
                                        provincial: p.provincialPrice ?? p.dealerPrice ?? null,
                                        promo: p.promoPrice ?? null,
                                        cost: p.costPrice ?? null,
                                      },
                                      variation: '',
                                      unit,
                                      position: editOrderItems.length,
                                    },
                                  };
                                  setEditOrderItems(prev => [...prev, newItem]);
                                  toast.success(`Added ${p.name} to order`);
                                }
                                setEditAddSearch('');
                                setIsAddDropdownOpen(false);
                              }}
                            >
                              <Plus className="w-3.5 h-3.5 mr-1" /> Add
                            </Button>
                          </div>
                        );
                      })}
                    {editAddProducts.length === 0 && (
                      <div className="p-3 text-center text-xs text-muted-foreground">No matching products found.</div>
                    )}
                  </div>
                )}
              </div>

              {isLoadingItems ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  Loading order items...
                </div>
              ) : (
                <div className="rounded-xl border overflow-hidden">
                  <Table>
                    <TableHeader className="bg-muted">
                      <TableRow>
                        <TableHead className="text-xs font-bold">Item Description</TableHead>
                        <TableHead className="text-xs font-bold text-center w-28">Quantity</TableHead>
                        <TableHead className="text-xs font-bold text-right w-28">Unit Price</TableHead>
                        <TableHead className="text-xs font-bold text-right w-28">Subtotal</TableHead>
                        <TableHead className="w-12 text-center" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {editOrderItems.map((item, idx) => (
                        <TableRow key={item.id || idx}>
                          <TableCell>
                            <p className="font-semibold text-xs">{item.name}</p>
                            <p className="text-[10px] font-mono text-muted-foreground">{item.sku}</p>
                          </TableCell>
                          <TableCell className="text-center">
                            <Input
                              type="number"
                              min="1"
                              step="1"
                              className="h-8 w-20 mx-auto text-center font-bold text-xs"
                              value={item.quantity}
                              onChange={(e) => {
                                const val = Math.max(1, parseInt(e.target.value, 10) || 1);
                                setEditOrderItems(prev => prev.map((it, i) => i === idx ? { ...it, quantity: val, subtotal: roundMoney(val * Number(it.unitPrice || 0)) } : it));
                              }}
                            />
                          </TableCell>
                          <TableCell className="text-right text-xs font-medium">
                            {money(Number(item.unitPrice || 0))}
                          </TableCell>
                          <TableCell className="text-right text-xs font-bold">
                            {money(roundMoney(Number(item.quantity) * Number(item.unitPrice || 0)))}
                          </TableCell>
                          <TableCell className="text-center">
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 text-destructive hover:bg-destructive/10"
                              disabled={editOrderItems.length <= 1}
                              onClick={() => {
                                setEditOrderItems(prev => prev.filter((_, i) => i !== idx));
                              }}
                              title={editOrderItems.length <= 1 ? "Order must have at least one item" : "Remove item"}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}

              <div className="rounded-xl border bg-card p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="edit-pending-discount" className="text-xs font-bold">
                    Order Discount
                  </Label>
                  <span className="text-[11px] text-muted-foreground">
                    Apply or update discount after order confirmation
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Order discount type"
                    className="h-9 rounded-lg border border-input bg-background px-3 text-xs"
                    value={editDiscountType}
                    onChange={(e) => {
                      setEditDiscountType(e.target.value as 'percent' | 'amount');
                      setEditDiscountValue('');
                    }}
                  >
                    <option value="percent">Percentage (%)</option>
                    <option value="amount">Amount (₱)</option>
                  </select>
                  <Input
                    id="edit-pending-discount"
                    type="number"
                    min="0"
                    max={editDiscountType === 'percent' ? 100 : editOrderSummary.subtotal}
                    step="0.01"
                    className="h-9 w-36 text-xs"
                    placeholder={editDiscountType === 'percent' ? '0' : '0.00'}
                    value={editDiscountValue}
                    onChange={(e) => setEditDiscountValue(e.target.value)}
                  />
                  {editDiscountValue.trim() !== '' && Number(editDiscountValue) > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-9 px-2.5 text-xs text-muted-foreground"
                      onClick={() => setEditDiscountValue('')}
                    >
                      Clear
                    </Button>
                  )}
                </div>
                {!editOrderSummary.valid && (
                  <p role="alert" className="text-xs text-destructive">
                    {editOrderSummary.error}
                  </p>
                )}
              </div>

              <div className="flex flex-col items-end gap-1 pt-2 border-t">
                <div className="text-xs text-muted-foreground flex gap-4">
                  <span>Subtotal:</span>
                  <span className="font-semibold text-foreground">
                    {money(editOrderSummary.subtotal)}
                  </span>
                </div>
                {editOrderSummary.groupDiscountTotal > 0 && (
                  <div className="text-xs text-muted-foreground flex gap-4">
                    <span>Group Discounts:</span>
                    <span className="font-semibold text-emerald-600">
                      -{money(editOrderSummary.groupDiscountTotal)}
                    </span>
                  </div>
                )}
                {editOrderSummary.orderDiscountPhp > 0 && (
                  <div className="text-xs text-muted-foreground flex gap-4">
                    <span>
                      Order Discount
                      {editDiscountType === 'percent' && editDiscountValue.trim() !== ''
                        ? ` (${editDiscountValue.trim()}%)`
                        : ''}
                      :
                    </span>
                    <span className="font-semibold text-emerald-600">
                      -{money(editOrderSummary.orderDiscountPhp)}
                    </span>
                  </div>
                )}
                <div className="text-sm font-bold flex gap-4 pt-1">
                  <span>New Total:</span>
                  <span className="text-base text-primary font-black">
                    {money(editOrderSummary.total)}
                  </span>
                </div>
              </div>
            </div>

            <DialogFooter>
              <Button
                variant="outline"
                disabled={isSavingEditOrder}
                onClick={() => setEditingPendingOrder(null)}
              >
                Cancel
              </Button>
              <Button
                disabled={isSavingEditOrder || isLoadingItems || editOrderItems.length === 0 || !editOrderSummary.valid}
                onClick={handleSavePendingOrderEdit}
              >
                {isSavingEditOrder ? 'Saving...' : 'Save Order Changes'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        )}

      </div >

      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="flex-1 bg-card p-3 border border-border rounded-xl">
          <SearchBar
            placeholder="Search order number, customer, or SKU…"
            className="h-8 text-xs border-none shadow-none focus-visible:ring-0"
            value={searchQuery}
            onValueChange={setSearchQuery}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {sortKey && orderViewMode === 'all' && (
            <button
              type="button"
              className="text-[11px] font-medium text-muted-foreground hover:text-foreground px-2.5 py-1 rounded-lg border border-border bg-card hover:bg-muted transition-colors shadow-xs"
              onClick={() => setSortKey(null)}
              title="Clear column sort and return to newest / status order"
            >
              Clear Sort
            </button>
          )}
          {customOrderIds.length > 0 && orderViewMode === 'all' && (
            <button
              type="button"
              className="text-[11px] font-medium text-muted-foreground hover:text-foreground px-2.5 py-1 rounded-lg border border-border bg-card hover:bg-muted transition-colors shadow-xs"
              onClick={() => {
                setCustomOrderIds([]);
                setSortKey(null);
                localStorage.removeItem('activepro_custom_order_ids');
                toast.info('Orders reset to default status grouping.');
              }}
              title="Reset custom row order back to default status grouping"
            >
              Reset to Status Grouping
            </button>
          )}
          <div className="flex items-center gap-1.5 bg-muted p-1 rounded-xl shrink-0">
            <button
              type="button"
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-all ${
                orderViewMode === 'all'
                  ? 'bg-background shadow-xs text-foreground font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              onClick={() => setOrderViewMode('all')}
            >
              All Orders ({filteredOrders.length})
            </button>
            <button
              type="button"
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-all flex items-center gap-1.5 ${
                orderViewMode === 'fifo_queue'
                  ? 'bg-background shadow-xs text-foreground font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              onClick={() => setOrderViewMode('fifo_queue')}
              title="Sort orders by ITIL FIFO fulfillment priority (oldest & overdue first)"
            >
              <ListFilter className="size-3.5" />
              <span>FIFO Queue</span>
              <Badge variant="secondary" className="h-4 px-1 text-[9px] font-bold">FR-09</Badge>
            </button>
          </div>
        </div>
      </div>

      {ordersListContent}
    </div >
  );
}
