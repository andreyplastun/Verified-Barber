import { whatsappDigits } from "@shared/whatsapp-link";
import { LowScoreAlerts } from "@/components/admin/LowScoreAlerts";
import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { Calendar, Users, CheckCircle, Clock, Plus, ShieldCheck, MessageCircle, Copy, Check, UserCheck, UserX, Edit2, Trash2, Send, Power, PowerOff, AlertTriangle, Star, BarChart3, Eye, MousePointerClick, FileEdit, UserPlus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { Specialist, User } from "@shared/schema";
import { categoryLabels } from "@shared/schema";
import { LoginPhoneField } from "@/components/admin/LoginPhoneField";
import {ClaimInvitation,type InviteState} from "@/components/admin/ClaimInvitation";
import { RatingThemeSettings } from "@/components/admin/RatingThemeSettings";
import { AssistBotConnection } from "@/components/admin/AssistBotConnection";
import { SalonBookingLinks } from "@/components/admin/SalonBookingLinks";
import { normalizeClaimPhone } from "@shared/claim-phone";

type BookingWithDetails = {
  id: number;
  specialistId: number;
  customerName: string;
  customerPhone: string;
  appointmentTime: string;
  status: string;
  hasReview: boolean;
  specialistName: string;
  createdAt: string;
  magicLinkSent: boolean;
  magicLinkSentAt: string | null;
  followupSent: boolean;
  canSendFollowup: boolean;
  isExpired: boolean;
};

function DailyLimitInput({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [local, setLocal] = useState<string>(String(value));
  const [focused, setFocused] = useState(false);
  if (!focused && local !== String(value)) {
    setLocal(String(value));
  }
  const commit = () => {
    const v = parseInt(local, 10);
    if (Number.isFinite(v) && v > 0 && v <= 100 && v !== value) {
      onCommit(v);
    } else {
      setLocal(String(value));
    }
  };
  return (
    <Input
      type="number"
      inputMode="numeric"
      min={1}
      max={100}
      value={local}
      onFocus={(e) => { setFocused(true); e.currentTarget.select(); }}
      onChange={(e) => setLocal(e.target.value)}
      onBlur={() => { setFocused(false); commit(); }}
      onKeyDown={(e) => {
        if (e.key === "Enter") { e.currentTarget.blur(); }
        if (e.key === "Escape") { setLocal(String(value)); e.currentTarget.blur(); }
      }}
      data-testid="input-wa-daily-limit"
    />
  );
}

export default function AdminDashboard() {
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const { currentUser } = useAuth();
  const { toast } = useToast();
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [whatsappDialog, setWhatsappDialog] = useState<{ open: boolean; bookingId: number | null; whatsappText: string; magicLink: string; isFollowup: boolean }>({
    open: false,
    bookingId: null,
    whatsappText: "",
    magicLink: "",
    isFollowup: false,
  });
  const [copied, setCopied] = useState(false);
  
  const [formData, setFormData] = useState({
    specialistId: "",
    customerName: "",
    customerPhone: "",
    customerEmail: "",
    appointmentTime: "",
    durationMinutes: "",
  });

  const [activeTab, setActiveTab] = useState<"stats" | "bookings" | "specialists" | "claims" | "clients" | "whatsapp" | "theme">("bookings");
  const [statsPeriod, setStatsPeriod] = useState<"today" | "yesterday" | "week" | "month">("today");
  const { data: stats, isLoading: statsLoading } = useQuery<{
    period: string;
    visits: number;
    uniqueVisitors: number;
    whatsapp: { opens: number; reviews: number; views: number; clicks: number };
    unknown: { views: number; clicks: number };
    deviceUniques: number;
    totalEvents: number;
    registrations: { total: number; specialist: number; client: number };
    profileViews: number;
    bookingClicks: number;
    postReview: Record<string, number>;
    bookingChannels: Record<"site" | "link" | "all", { whatsapp: number; online: number }>;
    profileEdits: number;
    reviews: number;
    topProfiles: { id: number | null; name: string; count: number }[];
  }>({
    queryKey: ["/api/admin/stats", statsPeriod],
    queryFn: async () => {
      const res = await fetch(`/api/admin/stats?period=${statsPeriod}`, {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed to load stats");
      return res.json();
    },
    enabled: !!currentUser && activeTab === "stats",
  });
  const [waMessageLimit, setWaMessageLimit] = useState(50);
  const [waStatsPeriod, setWaStatsPeriod] = useState(7);
  const [specialistFormOpen, setSpecialistFormOpen] = useState(false);
  type AdminSpecialist = Specialist & { weeklyReviewLimit?: number | null };
  const [editingSpecialist, setEditingSpecialist] = useState<AdminSpecialist | null>(null);
  const [weeklyLimit, setWeeklyLimit] = useState("");
  const [specialistForm, setSpecialistForm] = useState({
    name: "",
    category: "barber",
    subcategory: "",
    city: "Алматы",
    serviceLocation: "",
    phone: "",
    status: "active",
  });

  const { data: specialists = [], refetch: refetchSpecialists } = useQuery<AdminSpecialist[]>({
    queryKey: ["/api/admin/specialists"],
    queryFn: async () => {
      const res = await fetch("/api/admin/specialists", {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed to fetch specialists");
      return res.json();
    },
    enabled: !!currentUser,
  });
  const selectedSpecialist = specialists.find((specialist) => specialist.id === Number(formData.specialistId));
  const selectedHasAltegio = !!selectedSpecialist?.altegioStaffId ||
    (!!selectedSpecialist?.altegioCompanyId && selectedSpecialist?.altegioConnectionStatus === "connected");
  // Mirrors the server: a nominal connection only counts after an Altegio-sourced booking arrived.
  const selectedBookingsQuery = useQuery<{ bookingSource?: string | null }[]>({
    queryKey: ["/api/specialists", selectedSpecialist?.id, "bookings", "admin-duration-check"],
    queryFn: async () => {
      const response = await fetch(`/api/specialists/${selectedSpecialist!.id}/bookings`, {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!response.ok) throw new Error("Не удалось проверить записи специалиста");
      return response.json();
    },
    enabled: !!currentUser && !!selectedSpecialist && selectedHasAltegio,
    retry: false,
  });
  const requiresManualDuration = !!selectedSpecialist &&
    !(selectedHasAltegio && selectedBookingsQuery.data?.some((booking) => booking.bookingSource === "altegio"));
  const checkingSource = !!selectedSpecialist && selectedHasAltegio && (selectedBookingsQuery.isPending || selectedBookingsQuery.isError);

  const { data: clients = [], isLoading: isLoadingClients, isError: isErrorClients } = useQuery<User[]>({
    queryKey: ["/api/admin/clients"],
    queryFn: async () => {
      const res = await fetch("/api/admin/clients", {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed to fetch clients");
      return res.json();
    },
    enabled: !!currentUser && activeTab === "clients",
  });

  const { data: reviewsTodayData } = useQuery<{ count: number }>({
    queryKey: ["/api/admin/reviews-today"],
    queryFn: async () => {
      const res = await fetch("/api/admin/reviews-today", {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) return { count: 0 };
      return res.json();
    },
    enabled: !!currentUser && pageVisible,
    staleTime: 300000,
    refetchInterval: 300000,
    refetchIntervalInBackground: false,
  });

  const { data: antifraudFlags = [] } = useQuery<Array<{ specialistId: number; specialistName: string; invalidPhoneCount: number }>>({
    queryKey: ["/api/admin/antifraud-flags"],
    queryFn: async () => {
      const res = await fetch("/api/admin/antifraud-flags", {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) return [];
      const data = await res.json();
      return data.flags || [];
    },
    enabled: !!currentUser && pageVisible,
    staleTime: 300000,
    refetchInterval: 300000,
    refetchIntervalInBackground: false,
  });

  const { data: bookingStats } = useQuery<{
    total: number;
    pending: number;
    completed: number;
    scheduled: number;
    readyToComplete: number;
    paymentPending: number;
  }>({
    queryKey: ["/api/admin/bookings/stats"],
    queryFn: async () => {
      const res = await fetch("/api/admin/bookings/stats", {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) return { total: 0, pending: 0, completed: 0, scheduled: 0, readyToComplete: 0, paymentPending: 0 };
      return res.json();
    },
    enabled: !!currentUser && pageVisible,
    staleTime: 300000,
    refetchInterval: 300000,
    refetchIntervalInBackground: false,
  });

  const { data: bookings = [], isLoading: bookingsLoading } = useQuery<BookingWithDetails[]>({
    queryKey: ["/api/admin/bookings", statusFilter],
    queryFn: async () => {
      const res = await fetch(`/api/admin/bookings?limit=200&status=${statusFilter}`, {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed to fetch bookings");
      return res.json();
    },
    enabled: !!currentUser,
  });

  const createBookingMutation = useMutation({
    mutationFn: async (data: typeof formData) => {
      const res = await fetch("/api/admin/bookings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-user-id": currentUser?.id || "",
        },
        body: JSON.stringify({
          ...data,
          ...(requiresManualDuration ? { durationMinutes: Number(data.durationMinutes) } : { durationMinutes: undefined }),
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Запись создана" });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/bookings"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/bookings/stats"] });
      setFormData({
        specialistId: "",
        customerName: "",
        customerPhone: "",
        customerEmail: "",
        appointmentTime: "",
        durationMinutes: "",
      });
    },
    onError: (err: Error) => {
      refetchClaims();
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  const completeBookingMutation = useMutation({
    mutationFn: async (bookingId: number) => {
      const res = await fetch(`/api/admin/bookings/${bookingId}/complete`, {
        method: "PATCH",
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Визит завершён" });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/bookings"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/bookings/stats"] });
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  const createMagicLinkMutation = useMutation({
    mutationFn: async (bookingId: number) => {
      const res = await fetch(`/api/admin/bookings/${bookingId}/create-magic-link`, {
        method: "POST",
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: (data, bookingId) => {
      setWhatsappDialog({
        open: true,
        bookingId,
        whatsappText: data.whatsappText,
        magicLink: data.magicLink,
        isFollowup: false,
      });
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  const createFollowupMutation = useMutation({
    mutationFn: async (bookingId: number) => {
      const res = await fetch(`/api/admin/bookings/${bookingId}/create-followup-magic-link`, {
        method: "POST",
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: (data, bookingId) => {
      setWhatsappDialog({
        open: true,
        bookingId,
        whatsappText: data.whatsappText,
        magicLink: data.magicLink,
        isFollowup: true,
      });
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  const createSpecialistMutation = useMutation({
    mutationFn: async (data: typeof specialistForm) => {
      const res = await fetch("/api/admin/specialists", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-user-id": currentUser?.id || "",
        },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Специалист создан" });
      refetchSpecialists();
      setSpecialistFormOpen(false);
      setSpecialistForm({
        name: "", category: "barber", subcategory: "", city: "Алматы",
        serviceLocation: "", phone: "", status: "active",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  const updateSpecialistMutation = useMutation({
    mutationFn: async ({ id, data }: { id: number; data: Partial<AdminSpecialist> }) => {
      const res = await fetch(`/api/admin/specialists/${id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-user-id": currentUser?.id || "",
        },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Специалист обновлён" });
      refetchSpecialists();
      setEditingSpecialist(null);
      setSpecialistFormOpen(false);
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  const deleteSpecialistMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`/api/admin/specialists/${id}`, {
        method: "DELETE",
        headers: {
          "x-user-id": currentUser?.id || "",
        },
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Специалист удалён" });
      refetchSpecialists();
      setEditingSpecialist(null);
      setSpecialistFormOpen(false);
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  const handleCopyWhatsapp = async () => {
    await navigator.clipboard.writeText(whatsappDialog.whatsappText);
    setCopied(true);
    toast({ title: "Скопировано!" });
    setTimeout(() => setCopied(false), 2000);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSpecialist || checkingSource) {
      toast({ title: "Не удалось определить источник записи", description: selectedBookingsQuery.isError ? "Не удалось проверить записи специалиста. Повторите попытку." : "Выберите специалиста и дождитесь проверки.", variant: "destructive" });
      return;
    }
    const duration = Number(formData.durationMinutes);
    if (requiresManualDuration && (!Number.isInteger(duration) || duration < 1 || duration > 1440)) {
      toast({ title: "Укажите длительность услуги от 1 до 1440 минут", variant: "destructive" });
      return;
    }
    createBookingMutation.mutate(formData);
  };

  type ClaimRequestWithName = {
    id: number;
    specialistId: number;
    phone: string | null;
    status: string;
    claimToken: string | null;
    tokenExpiresAt: string | null;
    tokenUsedAt: string | null;
    createdAt: string;
    resolvedAt: string | null;
    specialistName: string;
    notificationStatus: "queued" | "sending" | "sent" | "failed" | "skipped" | null;
    access?: {disputed_owner:string|null;dispute_decision:string|null;current_owner:string|null;legacy:boolean;verified_at:string|null;needs_review:boolean;reviewed_by:string|null;bound_user:string|null};
    invite?: InviteState|null;
    notificationError: string | null;
  };


  const { data: claimRequests = [], refetch: refetchClaims, isFetching: refreshingClaims, isLoading: loadingClaims, isError: claimsFailed } = useQuery<ClaimRequestWithName[]>({
    queryKey: ["/api/admin/claim-requests"],
    queryFn: async () => {
      const res = await fetch("/api/admin/claim-requests", {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed to fetch claims");
      return res.json();
    },
    enabled: !!currentUser && activeTab === "claims",
    // Refresh on entering the tab or after a mutation, not every 15 seconds.
    // Delivery status can be refreshed explicitly without repeatedly reading history.
    refetchInterval: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const approveClaimMutation = useMutation({
    mutationFn: async ({id,manualReview=false}:{id:number;manualReview?:boolean}) => {
      const r=await fetch(`/api/admin/claim-requests/${id}/approve`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manualReview})});const data=await r.json();if(!r.ok)throw Error(data.message);return data;
    },onSuccess:(d)=>{toast({title:d.notificationStatus==='queued'?'Профиль привязан. WhatsApp в очереди.':'Сверка сохранена. Привязка при входе по коду; сообщение не отправлено.'});refetchClaims()},onError:(e:Error)=>toast({title:'Не удалось одобрить',description:e.message,variant:'destructive'})
  });
  const decideDispute=useMutation({mutationFn:async({id,decision,expectedOwner}:{id:number;decision:'keep'|'transfer';expectedOwner:string|null})=>{
    const res=await fetch(`/api/admin/claim-requests/${id}/resolve-dispute`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({decision,expectedOwner})});if(!res.ok)throw Error((await res.json()).message);
  },onSuccess:()=>{toast({title:'Решение сохранено'});refetchClaims()},onError:(e:Error)=>{toast({title:e.message,variant:'destructive'});refetchClaims()}});
  const rejectClaimMutation = useMutation({
    mutationFn: async (claimId: number) => {
      const res = await fetch(`/api/admin/claim-requests/${claimId}/reject`, {
        method: "POST",
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Запрос отклонён" });
      refetchClaims();
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка", description: err.message, variant: "destructive" });
    },
  });

  type QueueStatusType = { byStatus: Record<string, number>; readyNow: number; futureQueued: number; nextScheduled: any[]; recentFailed: any[] };
  type WaSettingsType = { providerHealth?: {
    provider: string; problem: string | null; lastSent: string | null; delivery: string | null;
    pending: number | null; errors: {at:string; message:string}[];
  }; enabled: boolean; warmupStartDate: string; dailyLimit: number; followupEnabled?: boolean; sentToday?: number; sentTodayByType?: { primary: number; reminder: number }; sentYesterdayByType?: { primary: number; reminder: number }; deliveredTodayByType?: { primary: number; reminder: number }; deliveredYesterdayByType?: { primary: number; reminder: number }; failedDeliveryTodayByType?: { primary: number; reminder: number }; queueStatus?: QueueStatusType };
  type WaMessageType = {
    id: number; bookingId: number; customerPhone: string; customerName: string;
    specialistName: string; messageType: string; status: string; templateIndex: number;
    messageText: string; attempts: number; scheduledAt: string; sentAt: string | null;
    lastError: string | null; skipReason: string | null; priority: number; createdAt: string;
  };

  const { data: waSettings, refetch: refetchWaSettings } = useQuery<WaSettingsType>({
    queryKey: ["/api/admin/whatsapp/stats"],
    queryFn: async () => {
      const res = await fetch("/api/admin/whatsapp/stats", {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed");
      return res.json();
    },
    enabled: !!currentUser && activeTab === "whatsapp",
  });

  const { data: waMessagesData, refetch: refetchWaMessages } = useQuery<{ messages: WaMessageType[]; total: number; sentToday: number; sentTodayByType?: { primary: number; reminder: number }; sentYesterdayByType?: { primary: number; reminder: number } }>({
    queryKey: ["/api/admin/whatsapp/messages", waMessageLimit],
    queryFn: async () => {
      const res = await fetch(`/api/admin/whatsapp/messages?limit=${waMessageLimit}`, {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed");
      return res.json();
    },
    enabled: !!currentUser && activeTab === "whatsapp",
  });

  const { data: waConversion } = useQuery<{
    totalBookings: number;
    totalReviews: number;
    reviewsAfterPrimary: number;
    reviewsAfterFollowup: number;
    conversionPercent: number;
    primaryConversionPercent: number;
    followupIncrementPercent: number;
    followupSent: number;
    followupEfficiencyPercent: number;
    openedCount: number;
    conversionOpened: number;
    conversionNotOpened: number;
    openedAfterPrimaryNoReview: number;
    openedAfterFollowupNoReview: number;
    days: number;
  }>({
    queryKey: ["/api/admin/whatsapp/conversion", waStatsPeriod],
    queryFn: async () => {
      const res = await fetch(`/api/admin/whatsapp/conversion?days=${waStatsPeriod}`, {
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) throw new Error("Failed");
      return res.json();
    },
    enabled: !!currentUser && activeTab === "whatsapp",
  });

  const updateWaSettingsMutation = useMutation({
    mutationFn: async (data: Partial<WaSettingsType>) => {
      const res = await fetch("/api/admin/whatsapp/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-user-id": currentUser?.id || "" },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`${res.status} ${text || res.statusText}`);
      }
      return res.json();
    },
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: ["/api/admin/whatsapp/stats"] });
      const prev = queryClient.getQueryData<WaSettingsType>(["/api/admin/whatsapp/stats"]);
      if (prev) {
        queryClient.setQueryData<WaSettingsType>(["/api/admin/whatsapp/stats"], { ...prev, ...patch });
      }
      return { prev };
    },
    onSuccess: (data) => {
      queryClient.setQueryData<WaSettingsType>(["/api/admin/whatsapp/stats"], (prev) =>
        prev ? { ...prev, ...data } : data,
      );
      queryClient.invalidateQueries({ queryKey: ["/api/admin/whatsapp/stats"] });
      toast({ title: "Настройки WhatsApp сохранены" });
    },
    onError: (err: Error, _vars, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["/api/admin/whatsapp/stats"], ctx.prev);
      toast({ title: "Ошибка сохранения", description: err.message, variant: "destructive" });
    },
  });

  const forceSendWaMutation = useMutation({
    mutationFn: async (messageId: number) => {
      const res = await fetch(`/api/admin/whatsapp/messages/${messageId}/send-now`, {
        method: "POST",
        headers: { "x-user-id": currentUser?.id || "" },
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Сообщение отправлено" });
      refetchWaMessages();
    },
    onError: (err: Error) => {
      toast({ title: "Ошибка отправки", description: err.message, variant: "destructive" });
    },
  });

  const pendingClaimsCount = claimRequests.filter(c => c.status === "pending").length;
  const pendingSpecialistsCount = specialists.filter(s => s.status === "pending").length;

  type LocationType = { id: number; name: string; city: string; address: string; lat: string; lng: string; radius: number; isActive: boolean; createdAt: string };
  const { data: locationsData, refetch: refetchLocations } = useQuery<LocationType[]>({
    queryKey: ["/api/admin/locations"],
    queryFn: async () => {
      const res = await fetch("/api/admin/locations", { headers: { "x-user-id": currentUser?.id || "" } });
      if (!res.ok) throw new Error("Failed to fetch locations");
      return res.json();
    },
    enabled: false,
  });

  const filteredBookings = bookings;

  const pendingCount = bookingStats?.pending || 0;
  const completedCount = bookingStats?.completed || 0;

  return (
    <div className="min-h-screen bg-background p-4 pb-24">
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <ShieldCheck className="h-8 w-8 text-primary" />
            <h1 className="text-2xl font-bold" data-testid="text-admin-title">Панель администратора</h1>
          </div>
        </div>

        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "stats" | "bookings" | "specialists" | "claims" | "clients" | "whatsapp" | "theme")}>
          <TabsList className="grid w-full grid-cols-7 mb-4">
            <TabsTrigger value="stats" data-testid="tab-stats-main">
              <BarChart3 className="h-4 w-4 mr-1" />
              <span className="text-xs">Стата</span>
            </TabsTrigger>
            <TabsTrigger value="bookings" data-testid="tab-bookings-main" className="relative">
              <Calendar className="h-4 w-4 mr-1" />
              <span className="text-xs">Записи</span>
              {(reviewsTodayData?.count || 0) > 0 && (
                <span className="absolute -top-1 -right-1 bg-green-500 text-white text-[10px] font-bold rounded-full min-w-[16px] h-4 flex items-center justify-center px-0.5" data-testid="badge-reviews-today">
                  {reviewsTodayData?.count}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="specialists" data-testid="tab-specialists-main" className="relative">
              <Users className="h-4 w-4 mr-1" />
              <span className="text-xs">Спец-ты</span>
              {pendingSpecialistsCount > 0 && (
                <span className="absolute -top-1 -right-1 bg-orange-500 text-white text-[10px] font-bold rounded-full w-4 h-4 flex items-center justify-center" data-testid="badge-pending-specialists">
                  {pendingSpecialistsCount}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="claims" data-testid="tab-claims-main" className="relative">
              <UserCheck className="h-4 w-4 mr-1" />
              <span className="text-xs">Заявки</span>
              {pendingClaimsCount > 0 && (
                <span className="absolute -top-1 -right-1 bg-red-500 text-white text-[10px] font-bold rounded-full w-4 h-4 flex items-center justify-center">
                  {pendingClaimsCount}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="clients" data-testid="tab-clients-main">
              <UserPlus className="h-4 w-4 mr-1" />
              <span className="text-xs">Клиенты</span>
            </TabsTrigger>
            <TabsTrigger value="whatsapp" data-testid="tab-whatsapp-main">
              <Send className="h-4 w-4 mr-1" />
              <span className="text-xs">WA</span>
            </TabsTrigger>
            <TabsTrigger value="theme" data-testid="tab-theme-main">
              <Star className="h-4 w-4 mr-1" />
              <span className="text-xs">Значок</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {activeTab === "stats" && (
          <div className="space-y-4">
            <div className="flex gap-2" data-testid="stats-period-tabs">
              {([
                { v: "today", label: "Сегодня" },
                { v: "yesterday", label: "Вчера" },
                { v: "week", label: "Неделя" },
                { v: "month", label: "Месяц" },
              ] as const).map((p) => (
                <Button
                  key={p.v}
                  variant={statsPeriod === p.v ? "default" : "outline"}
                  size="sm"
                  onClick={() => setStatsPeriod(p.v)}
                  data-testid={`button-stats-period-${p.v}`}
                >
                  {p.label}
                </Button>
              ))}
            </div>

            {statsLoading ? (
              <div className="text-center text-muted-foreground py-8" data-testid="text-stats-loading">Загрузка…</div>
            ) : stats ? (
              <>
                {[
                  { title: "Самостоятельный трафик", items: [
                    { icon: Users, label: "Заходов в приложение", value: stats.visits, testid: "stat-visits" },
                    { icon: Eye, label: "Уникальных браузеров", value: stats.uniqueVisitors, testid: "stat-unique-visitors" },
                    { icon: Eye, label: "Открытий профилей", value: stats.profileViews, testid: "stat-profile-views" },
                    { icon: MousePointerClick, label: "Попыток записаться", value: stats.bookingClicks, channels: stats.bookingChannels?.site, testid: "stat-booking-clicks" },
                  ] },
                  { title: "По ссылкам из WhatsApp", items: [
                    { icon: Eye, label: "Открытий ссылки на отзыв", value: stats.whatsapp.opens, testid: "stat-wa-opens" },
                    { icon: Star, label: "Отзывов по ссылке", value: stats.whatsapp.reviews, testid: "stat-wa-reviews" },
                    { icon: Eye, label: "Открытий профилей", value: stats.whatsapp.views, testid: "stat-wa-views" },
                    { icon: MousePointerClick, label: "Попыток записаться", value: stats.whatsapp.clicks, channels: stats.bookingChannels?.link, testid: "stat-wa-clicks" },
                  ] },
                  { title: "Всего по сервису", items: [
                    { icon: Eye, label: "Открытий профилей", value: stats.profileViews + stats.whatsapp.views + stats.unknown.views, testid: "stat-total-views" },
                    { icon: MousePointerClick, label: "Попыток записаться", value: stats.bookingClicks + stats.whatsapp.clicks + stats.unknown.clicks, channels: stats.bookingChannels?.all, testid: "stat-total-clicks" },
                    { icon: UserPlus, label: "Регистраций", value: stats.registrations.total, testid: "stat-registrations" },
                    { icon: FileEdit, label: "Специалистов редактировали профиль", value: stats.profileEdits, testid: "stat-profile-edits" },
                    { icon: Star, label: "Отзывов оставлено", value: stats.reviews, testid: "stat-reviews" },
                  ] },
                ].map(group => (
                  <section key={group.title} className="space-y-2">
                    <h3 className="font-semibold text-sm">{group.title}</h3>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                      {group.items.map(m => (
                        <Card key={m.testid}>
                          <CardContent className="p-3 h-full flex flex-col justify-between">
                            <div className="flex items-center gap-2 text-muted-foreground mb-1">
                              <m.icon className="h-4 w-4 shrink-0" />
                              <span className="text-xs">{m.label}</span>
                            </div>
                            <div className="text-2xl font-bold" data-testid={`text-${m.testid}`}>{m.value}</div>
                            {"channels" in m && m.channels && (
                              <div className="mt-1 space-y-1 text-xs text-muted-foreground tabular-nums">
                                <div className="flex justify-between gap-1">WhatsApp <span>{m.channels.whatsapp}</span></div>
                                <div className="flex justify-between gap-1">Онлайн-запись <span>{m.channels.online}</span></div>
                                {m.value > m.channels.whatsapp + m.channels.online && (
                                  <div className="flex justify-between gap-1">Другие <span>{m.value - m.channels.whatsapp - m.channels.online}</span></div>
                                )}
                              </div>
                            )}
                          </CardContent>
                        </Card>
                      ))}
                    </div>
                  </section>
                ))}
                {(stats.unknown.views > 0 || stats.unknown.clicks > 0) && (
                  <p className="text-xs text-muted-foreground">Без данных об источнике: открытий профилей — {stats.unknown.views}, попыток записаться — {stats.unknown.clicks}. Учтены в общем итоге.</p>
                )}

                {stats.registrations.total > 0 && (
                  <div className="text-xs text-muted-foreground" data-testid="text-stats-reg-breakdown">
                    Регистраций: специалистов — {stats.registrations.specialist}, клиентов — {stats.registrations.client}
                  </div>
                )}

                <Card>
                  <CardContent className="p-3">
                    <div className="flex items-center gap-2 mb-2">
                      <BarChart3 className="h-4 w-4 text-primary" />
                      <span className="font-semibold text-sm">Открытия профилей · все источники</span>
                    </div>
                    {stats.topProfiles.length === 0 ? (
                      <div className="text-xs text-muted-foreground" data-testid="text-top-profiles-empty">Нет данных за период</div>
                    ) : (
                      <div className="space-y-1 max-h-64 overflow-y-auto">
                        {stats.topProfiles.map((p, i) => (
                          <div key={`${p.id}-${i}`} className="flex items-center justify-between text-sm" data-testid={`row-top-profile-${p.id}`}>
                            <span className="truncate mr-2">{i + 1}. {p.name}</span>
                            <span className="font-semibold tabular-nums">{p.count}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>

                {stats.postReview && (
                  <Card><CardContent className="p-3 space-y-2 text-sm">
                    <h3 className="font-semibold">Экран после отзыва</h3>
                    {Object.entries({
                      post_review_view: "Показов экрана",
                      post_review_rebook: "Записаться снова",
                      post_review_browse: "Другие мастера",
                      post_review_share: "Поделиться Rateus",
                      post_review_install: "На главный экран",
                    }).map(([key, label]) => (
                      <div className="flex justify-between gap-3" key={key}>
                        <span className="text-muted-foreground">{label}</span>
                        <span className="font-semibold tabular-nums" data-testid={`stat-${key}`}>{stats.postReview[key]}</span>
                      </div>
                    ))}
                    <p className="text-xs text-muted-foreground">По кнопкам считаются нажатия, а не завершённые действия.</p>
                  </CardContent></Card>
                )}
                <p className="text-[11px] text-muted-foreground leading-snug" data-testid="text-stats-note">
                  Заход — загрузка сайта без ссылки на отзыв или подтверждение визита. Уникальные браузеры считаются только среди этих заходов. Попытка записаться — нажатие кнопки, не подтверждённая запись.
                </p>
              </>
            ) : (
              <div className="text-center text-muted-foreground py-8" data-testid="text-stats-error">Не удалось загрузить статистику</div>
            )}
          </div>
        )}

        {activeTab === "bookings" && (
          <>
        <div className="grid grid-cols-4 gap-3">
          <Card>
            <CardContent className="p-3 flex items-center gap-2">
              <Calendar className="h-6 w-6 text-muted-foreground flex-shrink-0" />
              <div>
                <p className="text-xl font-bold" data-testid="text-total-bookings">{bookingStats?.total || 0}</p>
                <p className="text-[10px] text-muted-foreground">Записей</p>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3 flex items-center gap-2">
              <Clock className="h-6 w-6 text-yellow-500 flex-shrink-0" />
              <div>
                <p className="text-xl font-bold" data-testid="text-pending-count">{pendingCount}</p>
                <p className="text-[10px] text-muted-foreground">Ожидают</p>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3 flex items-center gap-2">
              <CheckCircle className="h-6 w-6 text-green-500 flex-shrink-0" />
              <div>
                <p className="text-xl font-bold" data-testid="text-completed-count">{completedCount}</p>
                <p className="text-[10px] text-muted-foreground">Завершено</p>
              </div>
            </CardContent>
          </Card>
          <Card className={(reviewsTodayData?.count || 0) > 0 ? "border-green-500/50 bg-green-50/50 dark:bg-green-950/20" : ""}>
            <CardContent className="p-3 flex items-center gap-2">
              <Star className={`h-6 w-6 flex-shrink-0 ${(reviewsTodayData?.count || 0) > 0 ? "text-green-500" : "text-muted-foreground"}`} />
              <div>
                <p className="text-xl font-bold" data-testid="text-reviews-today">{reviewsTodayData?.count || 0}</p>
                <p className="text-[10px] text-muted-foreground">Отзывов сегодня</p>
              </div>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Plus size={20} />
              Создать запись
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="customerName">Имя клиента</Label>
                  <Input
                    id="customerName"
                    placeholder="Введите имя"
                    value={formData.customerName}
                    onChange={(e) => setFormData({ ...formData, customerName: e.target.value })}
                    required
                    data-testid="input-customer-name"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="customerEmail">Email клиента</Label>
                  <Input
                    id="customerEmail"
                    type="text"
                    inputMode="email"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder="client@example.com"
                    value={formData.customerEmail}
                    onChange={(e) => setFormData({ ...formData, customerEmail: e.target.value })}
                    required
                    data-testid="input-customer-email"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="customerPhone">Телефон</Label>
                  <Input
                    id="customerPhone"
                    placeholder="Введите номер"
                    value={formData.customerPhone}
                    onChange={(e) => setFormData({ ...formData, customerPhone: e.target.value })}
                    required
                    data-testid="input-customer-phone"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="specialist">Барбер</Label>
                  <Select
                    value={formData.specialistId}
                    onValueChange={(value) => setFormData({ ...formData, specialistId: value })}
                  >
                    <SelectTrigger data-testid="select-specialist">
                      <SelectValue placeholder="Выберите барбера" />
                    </SelectTrigger>
                    <SelectContent>
                      {specialists.map((s) => (
                        <SelectItem key={s.id} value={String(s.id)} data-testid={`select-specialist-${s.id}`}>
                          {s.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="appointmentTime">Дата и время</Label>
                <Input
                  id="appointmentTime"
                  type="datetime-local"
                  value={formData.appointmentTime}
                  min={(() => { const d = new Date(Date.now() - 24*60*60*1000); const y = d.getFullYear(); const m = String(d.getMonth()+1).padStart(2,'0'); const day = String(d.getDate()).padStart(2,'0'); const h = String(d.getHours()).padStart(2,'0'); const min = String(d.getMinutes()).padStart(2,'0'); return `${y}-${m}-${day}T${h}:${min}`; })()}
                  onChange={(e) => {
                    const val = e.target.value;
                    const selected = new Date(val);
                    const cutoff = new Date(Date.now() - 24*60*60*1000);
                    if (selected < cutoff) return;
                    setFormData({ ...formData, appointmentTime: val });
                  }}
                  required
                  data-testid="input-appointment-time"
                />
              </div>
              {requiresManualDuration && (
                <div className="space-y-2">
                  <Label htmlFor="durationMinutes">Длительность услуги (минуты)</Label>
                  <Input
                    id="durationMinutes"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={1440}
                    step={1}
                    value={formData.durationMinutes}
                    onChange={(event) => setFormData({ ...formData, durationMinutes: event.target.value })}
                    placeholder="Например, 60"
                    required
                    data-testid="input-admin-booking-duration"
                  />
                  {formData.appointmentTime && Number(formData.durationMinutes) >= 1 && Number(formData.durationMinutes) <= 1440 && (
                    <p className="text-xs text-muted-foreground" data-testid="text-admin-expected-visit-end">
                      Расчётное окончание: {new Date(new Date(formData.appointmentTime).getTime() + Number(formData.durationMinutes) * 60_000).toLocaleString("ru-KZ")}.
                      {' '}Тогда попросим клиента подтвердить визит.
                    </p>
                  )}
                </div>
              )}
              {checkingSource && (
                <p className="text-xs text-muted-foreground" role={selectedBookingsQuery.isError ? "alert" : undefined}>
                  {selectedBookingsQuery.isError ? (
                    <>Не удалось проверить источник записи. <button type="button" className="underline" onClick={() => void selectedBookingsQuery.refetch()}>Повторить проверку</button></>
                  ) : "Проверяем источник записей специалиста…"}
                </p>
              )}

              <Button 
                type="submit" 
                className="w-full" 
                disabled={createBookingMutation.isPending || !selectedSpecialist || checkingSource}
                data-testid="button-create-booking"
              >
                {createBookingMutation.isPending ? "Создание..." : "Создать запись"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users size={20} />
              Все записи
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Tabs value={statusFilter} onValueChange={setStatusFilter}>
              <TabsList className="grid w-full grid-cols-3 mb-4">
                <TabsTrigger value="all" data-testid="tab-all">
                  Все ({bookings.length})
                </TabsTrigger>
                <TabsTrigger value="pending" data-testid="tab-pending">
                  Ожидают ({pendingCount})
                </TabsTrigger>
                <TabsTrigger value="completed" data-testid="tab-completed">
                  Завершены ({completedCount})
                </TabsTrigger>
              </TabsList>

              <div className="space-y-3">
                {bookingsLoading ? (
                  <div className="text-center py-8 text-muted-foreground">Загрузка...</div>
                ) : filteredBookings.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground">
                    Записи не найдены
                  </div>
                ) : (
                  filteredBookings.map((booking) => (
                    <div
                      key={booking.id}
                      className="flex items-center justify-between p-4 bg-muted/30 rounded-lg border"
                      data-testid={`booking-row-${booking.id}`}
                    >
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-medium" data-testid={`text-booking-customer-${booking.id}`}>
                            {booking.customerName}
                          </span>
                          <span className={`px-2 py-0.5 text-[10px] rounded-full font-bold ${
                            booking.status === "completed" 
                              ? "bg-green-500/10 text-green-500" 
                              : "bg-yellow-500/10 text-yellow-500"
                          }`}>
                            {booking.status}
                          </span>
                          {booking.hasReview && (
                            <span className="px-2 py-0.5 text-[10px] rounded-full font-bold bg-blue-500/10 text-blue-500">
                              Есть отзыв
                            </span>
                          )}
                        </div>
                        <div className="text-sm text-muted-foreground mt-1">
                          <span data-testid={`text-booking-specialist-${booking.id}`}>
                            {booking.specialistName}
                          </span>
                          <span className="mx-2">•</span>
                          <span data-testid={`text-booking-time-${booking.id}`}>
                            {new Date(booking.appointmentTime).toLocaleString()}
                          </span>
                        </div>
                        <div className="text-xs text-muted-foreground mt-1">
                          ID: {booking.id} • Тел: {booking.customerPhone}
                        </div>
                      </div>
                      <div className="flex gap-2">
                        {booking.status === "pending" && (
                          <Button
                            size="sm"
                            onClick={() => completeBookingMutation.mutate(booking.id)}
                            disabled={completeBookingMutation.isPending}
                            data-testid={`button-complete-${booking.id}`}
                          >
                            <CheckCircle className="h-4 w-4 mr-1" />
                            Завершить
                          </Button>
                        )}
                        {booking.status === "completed" && !booking.hasReview && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              if (!booking.magicLinkSent) {
                                createMagicLinkMutation.mutate(booking.id);
                              } else if (booking.canSendFollowup) {
                                createFollowupMutation.mutate(booking.id);
                              } else if (booking.isExpired) {
                                toast({ 
                                  title: "Время для отзыва истекло (48ч)",
                                  variant: "destructive" 
                                });
                              } else {
                                toast({ 
                                  title: booking.followupSent 
                                    ? "Повторное сообщение уже отправлено" 
                                    : "Подождите 20 часов для повторной отправки",
                                  variant: "destructive" 
                                });
                              }
                            }}
                            disabled={createMagicLinkMutation.isPending || createFollowupMutation.isPending || (booking.magicLinkSent && !booking.canSendFollowup)}
                            data-testid={`button-whatsapp-${booking.id}`}
                            title={
                              booking.isExpired 
                                ? "Время истекло (48ч)" 
                                : booking.magicLinkSent && !booking.canSendFollowup 
                                  ? (booking.followupSent ? "Повторное уже отправлено" : "Повторная отправка через 20ч") 
                                  : undefined
                            }
                          >
                            <MessageCircle className="h-4 w-4 mr-1" />
                            WhatsApp
                            {booking.canSendFollowup && (
                              <Badge variant="secondary" className="ml-1 h-5 w-5 p-0 flex items-center justify-center text-xs">
                                2
                              </Badge>
                            )}
                          </Button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </Tabs>
          </CardContent>
        </Card>
          </>
        )}

        {activeTab === "specialists" && <SalonBookingLinks />}
        {activeTab === "specialists" && (
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="flex items-center gap-2">
                <Users size={20} />
                Все специалисты
              </CardTitle>
              <Button
                size="sm"
                onClick={() => {
                  setEditingSpecialist(null);
                  setSpecialistForm({
                    name: "", category: "barber", subcategory: "", city: "Алматы",
                    serviceLocation: "", phone: "", status: "active",
                  });
                  setSpecialistFormOpen(true);
                }}
                data-testid="button-add-specialist"
              >
                <Plus className="h-4 w-4 mr-2" />
                Добавить
              </Button>
            </CardHeader>
            <CardContent>
              <div className="space-y-3">
                {specialists.filter(s => s.status === 'pending').length > 0 && (
                  <div className="mb-4">
                    <h3 className="text-sm font-medium text-muted-foreground mb-2">
                      Ожидают активации ({specialists.filter(s => s.status === 'pending').length})
                    </h3>
                    {specialists.filter(s => s.status === 'pending').map((s) => (
                      <div key={s.id} className="flex items-center justify-between p-3 border rounded-lg mb-2 bg-yellow-50 dark:bg-yellow-900/20">
                        <div className="flex items-center gap-3">
                          <UserX className="h-5 w-5 text-yellow-500" />
                          <div>
                            <p className="font-medium">{s.name}</p>
                            <p className="text-xs text-muted-foreground">
                              {categoryLabels[s.category as keyof typeof categoryLabels] || s.category} • {s.city}
                              {s.phone && ` • ${s.phone}`}
                              {s.weeklyReviewLimit && <span className="block">Лимит ссылок: {s.weeklyReviewLimit} за 7 дней</span>}
                            </p>
                          </div>
                        </div>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setEditingSpecialist(s);
                              setWeeklyLimit(s.weeklyReviewLimit?.toString() ?? "");
                              setSpecialistForm({
                                name: s.name,
                                category: s.category,
                                subcategory: s.subcategory || "",
                                city: s.city || "Алматы",
                                serviceLocation: s.serviceLocation || "",
                                phone: s.phone || "",
                                status: s.status || "pending",
                              });
                              setSpecialistFormOpen(true);
                            }}
                            data-testid={`button-edit-specialist-${s.id}`}
                          >
                            <Edit2 className="h-4 w-4" />
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => {
                              updateSpecialistMutation.mutate({
                                id: s.id,
                                data: { status: 'active', isActive: true }
                              });
                            }}
                            data-testid={`button-activate-specialist-${s.id}`}
                          >
                            <UserCheck className="h-4 w-4 mr-1" />
                            Активировать
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <h3 className="text-sm font-medium text-muted-foreground mb-2">
                  Активные ({specialists.filter(s => s.status === 'active').length})
                </h3>
                {specialists.filter(s => s.status === 'active').map((s) => {
                  const flag = antifraudFlags.find(f => f.specialistId === s.id);
                  return (
                  <div key={s.id} className="flex items-center justify-between p-3 border rounded-lg">
                    <div className="flex items-center gap-3">
                      <UserCheck className="h-5 w-5 text-green-500" />
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="font-medium">{s.name}</p>
                          {flag && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 text-[10px] font-medium" data-testid={`badge-antifraud-${s.id}`} title={`${flag.invalidPhoneCount} невалидных номеров сегодня`}>
                              <AlertTriangle className="h-3 w-3" />
                              {flag.invalidPhoneCount}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {categoryLabels[s.category as keyof typeof categoryLabels] || s.category} • {s.city}
                          {s.phone && ` • ${s.phone}`}
                          {s.weeklyReviewLimit && <span className="block">Лимит ссылок: {s.weeklyReviewLimit} за 7 дней</span>}
                        </p>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setEditingSpecialist(s);
                          setWeeklyLimit(s.weeklyReviewLimit?.toString() ?? "");
                          setSpecialistForm({
                            name: s.name,
                            category: s.category,
                            subcategory: s.subcategory || "",
                            city: s.city || "Алматы",
                            serviceLocation: s.serviceLocation || "",
                            phone: s.phone || "",
                            status: s.status || "active",
                          });
                          setSpecialistFormOpen(true);
                        }}
                        data-testid={`button-edit-specialist-${s.id}`}
                      >
                        <Edit2 className="h-4 w-4" />
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          updateSpecialistMutation.mutate({
                            id: s.id,
                            data: { status: 'pending', isActive: false }
                          });
                        }}
                        data-testid={`button-deactivate-specialist-${s.id}`}
                      >
                        <UserX className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        )}

        {activeTab === "claims" && (
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CardTitle className="flex items-center gap-2">
                  <UserCheck size={20} />
                  Заявки на профили
                </CardTitle>
                <Button variant="outline" size="sm" onClick={() => refetchClaims()} disabled={refreshingClaims} data-testid="button-refresh-claims">
                  {refreshingClaims ? "Обновление…" : "Обновить"}
                </Button>
              </div>
              <p className="text-sm text-muted-foreground">Чтобы увидеть новые заявки и текущий статус отправки, нажмите «Обновить».</p>
            </CardHeader>
            <CardContent>
              {claimsFailed && (
                <p role="alert" className="text-sm text-destructive mb-3">Не удалось обновить заявки. Нажмите «Обновить», чтобы повторить.</p>
              )}
              {loadingClaims ? (
                <p className="text-sm text-muted-foreground py-8 text-center">Загрузка заявок…</p>
              ) : claimRequests.length === 0 && !claimsFailed ? (
                <p className="text-sm text-muted-foreground text-center py-8" data-testid="text-no-claims">
                  Заявок пока нет
                </p>
              ) : (
                <div className="space-y-3">
                  {claimRequests.map((claim) => (
                    <div
                      key={claim.id}
                      className="p-4 border rounded-lg space-y-2"
                      data-testid={`claim-card-${claim.id}`}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div>
                          <p className="font-medium text-sm">{claim.specialistName}</p>
                          <p
                            className={`text-xs ${
                              claim.phone?.trim() && !normalizeClaimPhone(claim.phone)
                                ? "text-destructive"
                                : "text-muted-foreground"
                            }`}
                            data-testid={`text-claim-phone-${claim.id}`}
                          >
                            {!claim.phone?.trim()
                              ? "Номер не указан"
                              : normalizeClaimPhone(claim.phone)
                                ? claim.phone
                                : `Некорректный номер: ${claim.phone}`}
                          </p>
                        </div>
                        <Badge
                          variant={
                            claim.status === "pending" ? "secondary" :
                            claim.status === "approved" ? "default" : "destructive"
                          }
                          data-testid={`badge-claim-status-${claim.id}`}
                        >
                          {claim.access?.disputed_owner ? (claim.access.dispute_decision ? "Спор решён" : "Спор") : claim.status === "pending" ? "Ожидает" :
                           claim.status === "approved" ? "Одобрено" : "Отклонено"}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {new Date(claim.createdAt).toLocaleString("ru-RU")}
                      </p>

                      <p className="text-sm">{claim.access?.verified_at?'Номер подтверждён':'Номер не подтверждён'}{claim.access?.bound_user?' · Профиль привязан':''}</p>
                      {claim.access?.disputed_owner && (claim.access.dispute_decision ? <p>{claim.access.dispute_decision==='keep'?'Владелец сохранён':'Профиль передан заявителю'}</p> : <div className="space-y-2"><p>До решения спора данные клиентов закрыты.</p>{(['keep','transfer'] as const).map(decision=><Button key={decision} variant="outline" disabled={decideDispute.isPending} onClick={()=>{if(decision==='transfer'&&!window.confirm('Передать профиль заявителю? Прежний владелец потеряет доступ.'))return;decideDispute.mutate({id:claim.id,decision,expectedOwner:claim.access!.current_owner})}}>{decision==='keep'?'Оставить владельца':'Передать профиль заявителю'}</Button>)}</div>)}
                      {!claim.access?.disputed_owner && claim.access?.needs_review&&!claim.access.bound_user&&<p className="text-sm">{claim.access.reviewed_by?'Ручная сверка выполнена':'Требуется ручная сверка: у профиля уже есть аккаунт с доступом.'}</p>}
                      {claim.access && !claim.access.disputed_owner && !claim.access.bound_user && ((claim.status==='pending'&&claim.access.verified_at)||(claim.access.legacy&&claim.access.needs_review&&!claim.access.reviewed_by)) && <Button disabled={approveClaimMutation.isPending} onClick={()=>{const manual=!!claim.access?.needs_review;if(manual&&!window.confirm('Вы проверили права заявителя? Старый аккаунт сохранит свой доступ.'))return;approveClaimMutation.mutate({id:claim.id,manualReview:manual})}}>{claim.access.needs_review?'Подтвердить ручную сверку':'Одобрить'}</Button>}
                      {!claim.access?.disputed_owner && claim.status==='pending'&&<Button variant="outline" onClick={()=>rejectClaimMutation.mutate(claim.id)}>Отклонить</Button>}
                      {claim.invite && <ClaimInvitation id={claim.id} state={claim.invite} refresh={refetchClaims}/>}
                      {claim.notificationStatus&&<p className="text-xs">WhatsApp: {claim.notificationStatus}</p>}
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {activeTab === "clients" && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <UserPlus size={20} />
                Клиенты ({clients.length})
              </CardTitle>
            </CardHeader>
            <CardContent>
              {isLoadingClients ? (
                <p className="text-sm text-muted-foreground" data-testid="text-clients-loading">Загрузка...</p>
              ) : isErrorClients ? (
                <p className="text-sm text-destructive" data-testid="text-clients-error">Не удалось загрузить список клиентов</p>
              ) : clients.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="text-clients-empty">Пока нет зарегистрированных клиентов</p>
              ) : (
                <div className="space-y-2">
                  {clients
                    .slice()
                    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
                    .map((c) => (
                      <div
                        key={c.id}
                        className="flex items-center justify-between p-3 border rounded-lg"
                        data-testid={`row-client-${c.id}`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <UserPlus className="h-5 w-5 text-muted-foreground shrink-0" />
                          <div className="min-w-0">
                            <p className="font-medium truncate" data-testid={`text-client-email-${c.id}`}>{c.email}</p>
                            {c.createdAt && (
                              <p className="text-xs text-muted-foreground" data-testid={`text-client-date-${c.id}`}>
                                {new Date(c.createdAt).toLocaleDateString("ru-RU", {
                                  day: "numeric",
                                  month: "long",
                                  year: "numeric",
                                })}
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {activeTab === "theme" && (
          <RatingThemeSettings userId={currentUser?.id || ""} />
        )}

        {activeTab === "whatsapp" && (
          <div className="space-y-4">
            <LowScoreAlerts userId={currentUser?.id || ""} />
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-lg flex items-center gap-2">
                  <Send className="h-5 w-5" />
                  Настройки WhatsApp
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {waSettings?.providerHealth && <div className="space-y-1 text-sm" data-testid="wa-provider-health">
                  <p>Провайдер: {waSettings.providerHealth.provider === "cloud" ? "WhatsApp Cloud API" : waSettings.providerHealth.provider === "assistbot" ? "AssistBot" : "не настроен"}</p>
                  {waSettings.providerHealth.problem && <p role="alert" className="text-destructive">{waSettings.providerHealth.problem}</p>}
                  <p>Последняя отправка: {waSettings.providerHealth.lastSent ? new Date(waSettings.providerHealth.lastSent).toLocaleString("ru-RU", {timeZone:"Asia/Almaty"}) : "нет данных"}
                    {waSettings.providerHealth.lastSent && ` · ${({sent:"принято",read:"прочитано",delivered:"доставлено",failed:"не доставлено"} as Record<string,string>)[waSettings.providerHealth.delivery || ""] || "отправлено"}`}</p>
                  <p>Необработанные события Meta: {waSettings.providerHealth.pending ?? "нет данных"}</p>
                  {waSettings.providerHealth.errors.map((e,i)=><p key={i} className="text-xs text-destructive">{new Date(e.at).toLocaleString("ru-RU",{timeZone:"Asia/Almaty"})} · {e.message}</p>)}
                </div>}
                {waSettings?.providerHealth?.provider !== "cloud" && <AssistBotConnection specialists={specialists} />}
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="font-medium">Автоотправка</Label>
                    <p className="text-xs text-muted-foreground">Включить/выключить рассылку</p>
                  </div>
                  <Button
                    variant={waSettings?.enabled ? "default" : "outline"}
                    size="sm"
                    onClick={() => updateWaSettingsMutation.mutate({ enabled: !waSettings?.enabled })}
                    disabled={updateWaSettingsMutation.isPending}
                    data-testid="button-wa-toggle"
                  >
                    {waSettings?.enabled ? <Power className="h-4 w-4 mr-1" /> : <PowerOff className="h-4 w-4 mr-1" />}
                    {updateWaSettingsMutation.isPending ? "..." : waSettings?.enabled ? "Вкл" : "Выкл"}
                  </Button>
                </div>

                <div className="flex items-center justify-between">
                  <div>
                    <Label className="font-medium">Follow-up (напоминания)</Label>
                    <p className="text-xs text-muted-foreground">Второе сообщение через 20–24ч. Выкл → шлём только primary</p>
                  </div>
                  <Button
                    variant={waSettings?.followupEnabled !== false ? "default" : "outline"}
                    size="sm"
                    onClick={() => updateWaSettingsMutation.mutate({ followupEnabled: !(waSettings?.followupEnabled !== false) })}
                    disabled={updateWaSettingsMutation.isPending}
                    data-testid="button-wa-followup-toggle"
                  >
                    {waSettings?.followupEnabled !== false ? <Power className="h-4 w-4 mr-1" /> : <PowerOff className="h-4 w-4 mr-1" />}
                    {updateWaSettingsMutation.isPending ? "..." : waSettings?.followupEnabled !== false ? "Вкл" : "Выкл"}
                  </Button>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label className="text-sm">Дата начала прогрева</Label>
                    <Input
                      type="date"
                      value={waSettings?.warmupStartDate || ""}
                      onChange={(e) => updateWaSettingsMutation.mutate({ warmupStartDate: e.target.value })}
                      data-testid="input-wa-warmup-date"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-sm">Лимит / день</Label>
                    <DailyLimitInput
                      value={waSettings?.dailyLimit || 20}
                      onCommit={(v) => updateWaSettingsMutation.mutate({ dailyLimit: v })}
                    />
                  </div>
                </div>

                {waSettings && (() => {
                  const sentT = waSettings.sentTodayByType || { primary: 0, reminder: 0 };
                  const sentY = waSettings.sentYesterdayByType || { primary: 0, reminder: 0 };
                  return (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge variant="secondary" data-testid="badge-wa-sent-today">
                        Сегодня отдано: {sentT.primary} осн. + {sentT.reminder} follow-up
                      </Badge>
                      {(sentY.primary + sentY.reminder) > 0 && (
                        <Badge variant="outline" data-testid="badge-wa-sent-yesterday">
                          Вчера отдано: {sentY.primary} осн. + {sentY.reminder} follow-up
                        </Badge>
                      )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={async () => {
                        try {
                          const res = await fetch("/api/admin/whatsapp/backfill-reminders", {
                            method: "POST",
                            headers: { "x-user-id": currentUser?.id || "" },
                          });
                          const data = await res.json();
                          const detailStr = data.details?.length ? `\n${data.details.join('\n')}` : '';
                          toast({ title: `Follow-up: +${data.created} создано, ${data.skipped} пропущено`, description: detailStr || undefined });
                          refetchWaMessages();
                        } catch {
                          toast({ title: "Ошибка", variant: "destructive" });
                        }
                      }}
                      data-testid="button-wa-backfill"
                    >
                      Создать follow-up
                    </Button>
                    </div>
                  </div>
                  );
                })()}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-lg">Конверсия</CardTitle>
                  <Select value={String(waStatsPeriod)} onValueChange={(v) => setWaStatsPeriod(Number(v))}>
                    <SelectTrigger className="w-[130px] h-8 text-xs" data-testid="select-wa-stats-period">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="1">Сегодня</SelectItem>
                      <SelectItem value="-1">Вчера</SelectItem>
                      <SelectItem value="7">7 дней</SelectItem>
                      <SelectItem value="14">14 дней</SelectItem>
                      <SelectItem value="30">30 дней</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </CardHeader>
              <CardContent>
                {waConversion ? (
                  <div className="space-y-3">
                    <div className="text-center space-y-1">
                      <p className="text-3xl font-bold" data-testid="text-wa-conversion-percent">
                        {waConversion.totalBookings > 0 ? Math.round(waConversion.totalReviews / waConversion.totalBookings * 100) : 0}%
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {waConversion.totalReviews} отзывов / {waConversion.totalBookings} визитов
                        {' · '}
                        {waConversion.days === -1 ? 'за вчера' : waConversion.days === 1 ? 'за сегодня' : `за ${waConversion.days} дн.`}
                      </p>
                    </div>
                    <div className="space-y-2 pt-2">
                      <div className="flex justify-between items-center text-sm">
                        <span className="text-muted-foreground">После primary</span>
                        <span className="font-medium" data-testid="text-wa-primary-conversion">{waConversion.reviewsAfterPrimary}</span>
                      </div>
                      <div className="flex justify-between items-center text-sm">
                        <span className="text-muted-foreground">После follow-up</span>
                        <span className="font-medium text-green-600 dark:text-green-400" data-testid="text-wa-followup-increment">{waConversion.reviewsAfterFollowup}</span>
                      </div>
                      <div className="border-t pt-2 space-y-1">
                        <div className="text-[10px] text-muted-foreground italic pb-1">
                          Числа независимы: визиты сегодня — это сегодняшние записи, отзывы — это полученные сегодня (часто по более старым визитам).
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground">
                          <span>Всего визитов</span>
                          <span data-testid="text-wa-total-bookings">{waConversion.totalBookings}</span>
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground">
                          <span>Отзывов</span>
                          <span data-testid="text-wa-total-reviews">{waConversion.totalReviews} ({waConversion.reviewsAfterPrimary} после primary, {waConversion.reviewsAfterFollowup} после follow-up)</span>
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground">
                          <span>Follow-up отправлено</span>
                          <span data-testid="text-wa-followup-sent">{waConversion.followupSent}</span>
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground">
                          <span>Конверсия follow-up</span>
                          <span data-testid="text-wa-followup-efficiency">{waConversion.followupEfficiencyPercent}%</span>
                        </div>
                      </div>
                      <div className="border-t pt-2 space-y-1">
                        <div className="flex justify-between items-center text-xs text-muted-foreground">
                          <span>Открыли ссылку</span>
                          <span data-testid="text-wa-opened-count">{waConversion.openedCount}</span>
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground pl-3">
                          <span>↳ после primary, без отзыва</span>
                          <span data-testid="text-wa-opened-primary-no-review">{waConversion.openedAfterPrimaryNoReview}</span>
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground pl-3">
                          <span>↳ после follow-up, без отзыва</span>
                          <span data-testid="text-wa-opened-followup-no-review">{waConversion.openedAfterFollowupNoReview}</span>
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground">
                          <span>Конверсия (открыли)</span>
                          <span data-testid="text-wa-conversion-opened">{waConversion.conversionOpened}%</span>
                        </div>
                        <div className="flex justify-between items-center text-xs text-muted-foreground">
                          <span>Конверсия (не открыли)</span>
                          <span data-testid="text-wa-conversion-not-opened">{waConversion.conversionNotOpened}%</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground text-center py-4">Загрузка...</p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-lg">Лог сообщений</CardTitle>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="text-xs"
                      onClick={async () => {
                        try {
                          const res = await fetch("/api/admin/whatsapp/backfill-reminders", {
                            method: "POST",
                            headers: { "x-user-id": currentUser?.id || "" },
                          });
                          const data = await res.json();
                          const detailStr = data.details?.length ? `\n${data.details.join('\n')}` : '';
                          toast({ title: `Follow-up: +${data.created} создано, ${data.skipped} пропущено`, description: detailStr || undefined });
                          refetchWaMessages();
                        } catch {
                          toast({ title: "Ошибка", variant: "destructive" });
                        }
                      }}
                      data-testid="button-wa-backfill"
                    >
                      + Follow-up
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => refetchWaMessages()} data-testid="button-wa-refresh">
                      Обновить
                    </Button>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                {!waMessagesData?.messages?.length ? (
                  <p className="text-sm text-muted-foreground text-center py-4">Нет сообщений</p>
                ) : (
                  <div className="space-y-2 max-h-[60vh] overflow-y-auto">
                    {waMessagesData.messages.map((msg) => (
                      <div key={msg.id} className="border rounded-lg p-3 text-sm space-y-1" data-testid={`wa-message-${msg.id}`}>
                        <div className="flex items-center justify-between">
                          <span className="font-medium">{msg.customerName}</span>
                          <Badge
                            variant={
                              msg.status === "sent" ? "default" :
                              msg.status === "failed" ? "destructive" :
                              msg.status === "skipped" && msg.skipReason === "review_already_submitted" ? "default" :
                              msg.status === "skipped" ? "secondary" :
                              "outline"
                            }
                            className={msg.status === "skipped" && msg.skipReason === "review_already_submitted" ? "bg-green-600 hover:bg-green-700 text-white" : ""}
                            data-testid={`badge-wa-status-${msg.id}`}
                          >
                            {msg.status === "sent" && msg.messageType === "reminder" ? "Follow-up отправлен" :
                             msg.status === "sent" ? "Отправлено" :
                             msg.status === "failed" ? "Ошибка" :
                             msg.status === "skipped" && msg.skipReason === "review_already_submitted" ? "✓ Отзыв оставлен" :
                             msg.status === "skipped" ? "Пропущено" :
                             msg.status === "queued" && msg.messageType === "reminder" ? "Follow-up в очереди" :
                             msg.status === "queued" ? "В очереди" :
                             msg.status === "sending" ? "Отправка..." : msg.status}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <span>{msg.customerPhone}</span>
                          <span>•</span>
                          <span>{msg.messageType === "optout_confirm" ? "Подтверждение отписки" : msg.messageType === "primary" ? "Основное" : "Напоминание"}</span>
                          {msg.priority >= 100 && (
                            <>
                              <span>•</span>
                              <Badge variant="outline" className="h-5 border-amber-500 text-amber-700">
                                Новый клиент · приоритет
                              </Badge>
                            </>
                          )}
                          <span>•</span>
                          <span>T{msg.templateIndex + 1}</span>
                        </div>
                        <p className="text-xs bg-muted p-2 rounded whitespace-pre-wrap">{msg.messageText}</p>
                        {msg.lastError && (
                          <p className="text-xs text-destructive flex items-center gap-1">
                            <AlertTriangle className="h-3 w-3" />
                            {msg.lastError.substring(0, 100)}
                          </p>
                        )}
                        {msg.skipReason && msg.skipReason !== "review_already_submitted" && (
                          <p className="text-xs text-muted-foreground">Причина: {msg.skipReason}</p>
                        )}
                        <div className="flex items-center justify-between">
                          <p className="text-xs text-muted-foreground">
                            {msg.sentAt
                              ? `Отправлено: ${new Date(msg.sentAt).toLocaleString("ru-RU")}`
                              : `Запланировано: ${new Date(msg.scheduledAt).toLocaleString("ru-RU")}`}
                          </p>
                          {msg.status === "queued" && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs gap-1"
                              onClick={() => forceSendWaMutation.mutate(msg.id)}
                              disabled={forceSendWaMutation.isPending}
                              data-testid={`button-wa-force-send-${msg.id}`}
                            >
                              <Send className="h-3 w-3" />
                              Отправить сейчас
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                    {waMessagesData.total > waMessagesData.messages.length && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="w-full mt-2"
                        onClick={() => setWaMessageLimit(prev => Math.min(prev + 50, 200))}
                        data-testid="button-wa-load-more"
                      >
                        Загрузить ещё ({waMessagesData.total - waMessagesData.messages.length} осталось)
                      </Button>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        )}
      </div>

      <Sheet open={specialistFormOpen} onOpenChange={setSpecialistFormOpen}>
        <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto rounded-t-xl">
          <SheetHeader>
            <SheetTitle>
              {editingSpecialist ? "Редактировать специалиста" : "Добавить специалиста"}
            </SheetTitle>
          </SheetHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (editingSpecialist) {
                const data: Partial<AdminSpecialist> = {};
                if (weeklyLimit !== (editingSpecialist.weeklyReviewLimit?.toString() ?? "")) {
                  data.weeklyReviewLimit = weeklyLimit === "" ? null : Number(weeklyLimit);
                }
                // Editing just the quota must not rewrite the public profile or reactivate it.
                if (specialistForm.name !== editingSpecialist.name) data.name = specialistForm.name;
                if (specialistForm.category !== editingSpecialist.category) data.category = specialistForm.category as Specialist["category"];
                if (specialistForm.city !== editingSpecialist.city) data.city = specialistForm.city;
                if (specialistForm.phone !== (editingSpecialist.phone ?? "")) data.phone = specialistForm.phone || null;
                if (specialistForm.status !== editingSpecialist.status) {
                  data.status = specialistForm.status as Specialist["status"];
                  data.isActive = specialistForm.status === "active";
                }
                if (!Object.keys(data).length) { setSpecialistFormOpen(false); return; }
                updateSpecialistMutation.mutate({ id: editingSpecialist.id, data });
              } else {
                createSpecialistMutation.mutate(specialistForm);
              }
            }}
            className="space-y-4"
          >
            <div className="space-y-2">
              <Label>Имя</Label>
              <Input
                value={specialistForm.name}
                onChange={(e) => setSpecialistForm({ ...specialistForm, name: e.target.value })}
                required
                data-testid="input-specialist-name"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Категория</Label>
                <Select
                  value={specialistForm.category}
                  onValueChange={(v) => setSpecialistForm({ ...specialistForm, category: v })}
                >
                  <SelectTrigger data-testid="select-specialist-category">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(categoryLabels).map(([value, label]) => (
                      <SelectItem key={value} value={value}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Город</Label>
                <Select
                  value={specialistForm.city}
                  onValueChange={(v) => setSpecialistForm({ ...specialistForm, city: v })}
                >
                  <SelectTrigger data-testid="select-specialist-city">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="Алматы">Алматы</SelectItem>
                    <SelectItem value="Астана">Астана</SelectItem>
                    <SelectItem value="Караганда">Караганда</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label>Телефон</Label>
              <Input
                value={specialistForm.phone}
                onChange={(e) => setSpecialistForm({ ...specialistForm, phone: e.target.value })}
                placeholder="+7 777 123 4567"
                data-testid="input-specialist-phone"
              />
            </div>
            <div className="space-y-2">
              <Label>Статус</Label>
              <Select
                value={specialistForm.status}
                onValueChange={(v) => setSpecialistForm({ ...specialistForm, status: v })}
              >
                <SelectTrigger data-testid="select-specialist-status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">Активен</SelectItem>
                  <SelectItem value="pending">Ожидает</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {editingSpecialist && (
              <div className="space-y-2">
                <Label htmlFor="weekly-review-limit">Ссылки на отзыв за 7 дней</Label>
                <div className="flex items-center gap-2">
                  <Input id="weekly-review-limit" data-testid="input-weekly-review-limit" type="number"
                    inputMode="numeric" min={1} max={999} step={1} placeholder="Без ограничения"
                    value={weeklyLimit} onChange={e => setWeeklyLimit(e.target.value)} />
                  {weeklyLimit && <Button type="button" variant="outline" onClick={() => setWeeklyLimit("")}>Снять лимит</Button>}
                </div>
                <p className="text-xs text-muted-foreground">
                  {weeklyLimit && Number(weeklyLimit) > 0
                    ? `Не более ${Math.ceil(Number(weeklyLimit) / 7)} в день. Учитываются отправки за последние 7 дней.`
                    : "Действуют только общие ограничения рассылки."}
                </p>
              </div>
            )}
            {editingSpecialist && <LoginPhoneField specialistId={editingSpecialist.id} />}
            <Button
              type="submit"
              className="w-full"
              disabled={createSpecialistMutation.isPending || updateSpecialistMutation.isPending}
              data-testid="button-save-specialist"
            >
              {(createSpecialistMutation.isPending || updateSpecialistMutation.isPending)
                ? "Сохранение..."
                : editingSpecialist ? "Сохранить" : "Создать"}
            </Button>
            {editingSpecialist && (
              <Button
                type="button"
                variant="destructive"
                className="w-full mt-2"
                disabled={deleteSpecialistMutation.isPending}
                onClick={() => {
                  if (confirm("Удалить специалиста вместе с визитами, отзывами и обращениями WhatsApp в Rateus? Это действие нельзя отменить.")) {
                    deleteSpecialistMutation.mutate(editingSpecialist.id);
                  }
                }}
                data-testid="button-delete-specialist"
              >
                <Trash2 className="h-4 w-4 mr-2" />
                {deleteSpecialistMutation.isPending ? "Удаление..." : "Удалить специалиста"}
              </Button>
            )}
          </form>
        </SheetContent>
      </Sheet>

      <Dialog open={whatsappDialog.open} onOpenChange={(open) => setWhatsappDialog(prev => ({ ...prev, open }))}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <MessageCircle className="h-5 w-5 text-green-500" />
              Отправить в WhatsApp
              {whatsappDialog.isFollowup && (
                <Badge variant="secondary" className="ml-2">
                  2
                </Badge>
              )}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="bg-muted p-4 rounded-lg whitespace-pre-wrap text-sm">
              {whatsappDialog.whatsappText}
            </div>
            <div className="flex gap-2">
              <Button
                variant="outline"
                className="flex-1"
                onClick={handleCopyWhatsapp}
                data-testid="button-copy-whatsapp"
              >
                {copied ? <Check className="h-4 w-4 mr-2" /> : <Copy className="h-4 w-4 mr-2" />}
                {copied ? "Скопировано" : "Копировать текст"}
              </Button>
              <Button
                className="flex-1 bg-green-500 hover:bg-green-600"
                onClick={() => {
                  const booking = bookings.find(b => b.id === whatsappDialog.bookingId);
                  if (booking?.customerPhone) {
                    const phone = whatsappDigits(booking.customerPhone);
                    const encodedText = encodeURIComponent(whatsappDialog.whatsappText);
                    window.open(`https://wa.me/${phone}?text=${encodedText}`, '_blank');
                  }
                }}
                data-testid="button-open-whatsapp"
              >
                <MessageCircle className="h-4 w-4 mr-2" />
                Открыть WhatsApp
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

    </div>
  );
}
