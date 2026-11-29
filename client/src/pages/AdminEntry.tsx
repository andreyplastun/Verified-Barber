import { useAuth } from "@/contexts/AuthContext";
import AdminDashboard from "@/pages/AdminDashboard";
import { LoginForm } from "@/components/auth/LoginForm";
import { Redirect } from "wouter";

/**
 * Hidden email/password fallback. Not linked from anywhere on the site:
 * the owner and specialists without a bound WhatsApp number use it directly.
 */
export default function AdminEntry() {
  const { user, currentUser, loading, refetchUser } = useAuth();

  if (loading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-foreground">Loading...</div>;
  }
  if (user && currentUser?.role === "admin") return <AdminDashboard />;
  if (user) return <Redirect to={currentUser?.role === "specialist" ? "/specialist-dashboard" : "/"} />;

  return (
    <div className="min-h-[100dvh] bg-background flex items-center justify-center px-5">
      <div className="w-full max-w-sm space-y-6">
        <h1 className="text-xl font-bold text-center" data-testid="text-admin-login-title">Вход по почте</h1>
        <LoginForm
          onSuccess={async () => {
            await refetchUser();
          }}
        />
      </div>
    </div>
  );
}
