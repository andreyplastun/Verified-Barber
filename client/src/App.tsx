import { updateClarityTags, syncClarityAuth } from "@/lib/clarity";
import { useEffect, useRef } from "react";
import { Switch, Route, Redirect, useLocation, useSearch } from "wouter";
import { queryClient } from "./lib/queryClient";
import { trackAppOpen } from "@/lib/analytics";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import { ThemeProvider } from "@/contexts/ThemeContext";
import NotFound from "@/pages/not-found";

import SpecialistList from "@/pages/index";
import { barberCities } from "@shared/barber-cities";
import SpecialistProfile from "@/pages/SpecialistProfile";
import SpecialistReviews from "@/pages/SpecialistReviews";
import BookingPage from "@/pages/BookingPage";
import ReviewPage from "@/pages/ReviewPage";
import MagicReviewPage from "@/pages/MagicReviewPage";
import AdminDashboard from "@/pages/AdminDashboard";
import SpecialistDashboard from "@/pages/SpecialistDashboard";
import SpecialistOnboarding from "@/pages/SpecialistOnboarding";
import LoginPage from "@/pages/LoginPage";
import ResetPasswordPage from "@/pages/ResetPasswordPage";
import PrivacyPage from "@/pages/PrivacyPage";
import TermsPage from "@/pages/TermsPage";
import OfferPage from "@/pages/OfferPage";
import HowTrustWorksPage from "@/pages/HowTrustWorksPage";
import AdminEntry from "@/pages/AdminEntry";
import ForMastersPage from "@/pages/ForMastersPage";
import ClaimProfilePage from "@/pages/ClaimProfilePage";
import VisitConfirmationPage from "@/pages/VisitConfirmationPage";
import { Navigation } from "@/components/Navigation";
import { InstallBanner } from "@/components/InstallBanner";
import { useOnboardingSeen } from "@/hooks/useOnboardingSeen";

/** Old signup addresses: keep UTM/placement, remember an invite referrer, open the code login. */
function ToLogin() {
  const search = useSearch();
  const params = new URLSearchParams(search);
  const ref = params.get("ref");
  if (ref && /^\d+$/.test(ref)) {
    try { sessionStorage.setItem("referrer_specialist_id", ref); } catch { /* storage blocked */ }
  }
  params.delete("ref");
  const q = params.toString();
  return <Redirect to={`/login${q ? `?${q}` : ""}`} replace />;
}

function LoginRoute() {
  const { user, loading } = useAuth();

  if (loading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-foreground">Loading...</div>;
  }

  if (user) {
    return <Redirect to={user.role === "admin" ? "/admin-dashboard" : user.role === "specialist" ? "/specialist-dashboard" : "/"} />;
  }

  return <LoginPage />;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();

  if (loading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-foreground">Loading...</div>;
  }

  if (!user) {
    return <Redirect to="/login" />;
  }

  return <>{children}</>;
}

function AdminProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, currentUser, loading } = useAuth();

  if (loading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-foreground">Loading...</div>;
  }

  if (!user) {
    return <Redirect to="/login" />;
  }

  if (currentUser?.role !== 'admin') {
    return <Redirect to="/" />;
  }

  return <>{children}</>;
}

function HomeRoute() {
  const { currentUser, user, loading } = useAuth();

  if (loading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-foreground">Loading...</div>;
  }

  if (currentUser?.role === 'admin') {
    return <Redirect to="/admin-dashboard" />;
  }

  if (currentUser?.role === 'specialist') {
    if (!user?.onboardingCompleted) {
      return <Redirect to="/specialist-onboarding" />;
    }
    return <Redirect to="/specialist-dashboard" />;
  }

  return <SpecialistList />;
}

function SpecialistDashboardRoute() {
  const { user, loading } = useAuth();

  console.log("[DASHBOARD ROUTE]", { user, loading, onboardingCompleted: user?.onboardingCompleted });

  if (loading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-foreground">Loading...</div>;
  }

  if (!user) {
    return <Redirect to="/login" />;
  }

  if (user.role === 'specialist' && !user.onboardingCompleted) {
    console.log("[DASHBOARD ROUTE] Redirecting to onboarding because onboardingCompleted =", user.onboardingCompleted);
    return <Redirect to="/specialist-onboarding" />;
  }

  return <SpecialistDashboard />;
}

function SpecialistOnboardingRoute() {
  const { user, loading } = useAuth();

  if (loading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-foreground">Loading...</div>;
  }

  if (!user) {
    return <Redirect to="/login" />;
  }

  if (user.role !== 'specialist') {
    return <Redirect to="/" />;
  }

  if (user.onboardingCompleted) {
    return <Redirect to="/specialist-dashboard" />;
  }

  return <SpecialistOnboarding />;
}

function Router() {
  return (
    <Switch>
      <Route path="/login" component={LoginRoute} />
      <Route path="/reset-password" component={ResetPasswordPage} />
      <Route path="/signup" component={ToLogin} />
      <Route path="/" component={HomeRoute} />
      <Route path="/barbers/:city">
        {({ city }) => (
          <SpecialistList key={city} initialBarberCity={barberCities.find(c => c.slug === city)?.name} />
        )}
      </Route>
      <Route path="/specialist/:id" component={SpecialistProfile} />
      <Route path="/book/:id">
        <ProtectedRoute>
          <BookingPage />
        </ProtectedRoute>
      </Route>
      <Route path="/review/:bookingId">
        <ProtectedRoute>
          <ReviewPage />
        </ProtectedRoute>
      </Route>
      <Route path="/r/:token" component={MagicReviewPage} />
      <Route path="/review/:slug/:code" component={MagicReviewPage} />
      <Route path="/reviews" component={ReviewPage} />
      <Route path="/specialist/:id/reviews" component={SpecialistReviews} />
      <Route path="/specialists/:id/reviews" component={SpecialistReviews} />
      <Route path="/admin" component={AdminEntry} />
      <Route path="/admin-dashboard">
        <AdminProtectedRoute>
          <AdminDashboard />
        </AdminProtectedRoute>
      </Route>
      <Route path="/specialist-dashboard" component={SpecialistDashboardRoute} />
      <Route path="/specialist-onboarding" component={SpecialistOnboardingRoute} />
      <Route path="/specialist-signup" component={ToLogin} />
      <Route path="/create-profile" component={ToLogin} />
      <Route path="/join" component={ToLogin} />
      <Route path="/for-masters" component={ForMastersPage} />
      <Route path="/specialists" component={ForMastersPage} />
      <Route path="/privacy" component={PrivacyPage} />
      <Route path="/terms" component={TermsPage} />
      <Route path="/offer" component={OfferPage} />
      <Route path="/how-trust-works" component={HowTrustWorksPage} />
      <Route path="/claim/:token" component={ClaimProfilePage} />
      <Route path="/visit-confirm/:token" component={VisitConfirmationPage} />
      <Route component={NotFound} />
    </Switch>
  );
}

function AppContent() {
  const [location] = useLocation();
  const search = useSearch();
  const { user, authUser, loading, analyticsAuthReady } = useAuth();
  useEffect(() => {
    const resolved = analyticsAuthReady && !loading &&
      (!authUser || (user !== null && user.id === authUser.id));
    syncClarityAuth(resolved, user);
  }, [analyticsAuthReady, loading, authUser, user]);
  useEffect(() => { updateClarityTags(); }, [location, search]);

  const appOpenHandled = useRef(false);
  useEffect(() => {
    // Wait until auth is known: admin visits (and any later visit from a device
    // an admin has used) are internal traffic, not real app visits.
    const resolved = analyticsAuthReady && !loading &&
      (!authUser || (user !== null && user.id === authUser.id));
    if (!resolved) return;
    let internalDevice = false;
    try {
      if (user?.role === 'admin') localStorage.setItem('rateus_internal_device', '1');
      internalDevice = localStorage.getItem('rateus_internal_device') === '1';
    } catch {}
    if (appOpenHandled.current) return;
    appOpenHandled.current = true;
    // Don't count review-link openings (WhatsApp magic links) as real app visits.
    const path = window.location.pathname;
    const isReviewLink = path.startsWith('/r/') || path.startsWith('/review/') || path.startsWith('/visit-confirm/');
    if (!isReviewLink && !internalDevice) {
      trackAppOpen();
    }
  }, [analyticsAuthReady, loading, authUser, user]);
  const hideNavigation = location.startsWith('/r/') || location.startsWith('/claim/') || location.startsWith('/review/') || location.startsWith('/visit-confirm/');
  const isCriticalFlow = location.startsWith('/r/') || location.startsWith('/review/') || location.startsWith('/book/') || location.startsWith('/claim/') || location.startsWith('/visit-confirm/');
  const hideInstallBanner = isCriticalFlow || location === '/auth' || location === '/join' || !user || user.role === 'admin';

  const onboardingType = user?.role === "specialist" ? "pro" : "client";
  const { seen: onboardingSeen, markSeen: markOnboardingSeen } = useOnboardingSeen(onboardingType);

  const shouldShowOnboarding = !isCriticalFlow && onboardingSeen === false;

  return (
    <div className="min-h-screen bg-background">
      <Router />
      {!hideNavigation && <Navigation />}
      {!hideInstallBanner && <InstallBanner />}
    </div>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <AuthProvider>
          <TooltipProvider>
            <AppContent />
            <Toaster />
          </TooltipProvider>
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

export default App;
