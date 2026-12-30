import { Link, useLocation } from "wouter";
import { Home, ShieldCheck, LogIn, LogOut, User, UserCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAuth } from "@/contexts/AuthContext";
import { signOut } from "@/lib/auth";
import { queryClient } from "@/lib/queryClient";
import { useQuery } from "@tanstack/react-query";
import { getAttribution, loginUrl } from "@/lib/attribution";
import { trackEvent } from "@/lib/analytics";

export function Navigation() {
  const [location] = useLocation();
  const { authUser, currentUser, loading } = useAuth();

  const handleLogout = async () => {
    await signOut();
    queryClient.clear();
    window.location.href = "/login";
  };

  const specialistMatch = location.match(/^\/specialist\/(\d+)$/);
  const specialistId = specialistMatch ? parseInt(specialistMatch[1]) : null;

  const { data: claimStatus } = useQuery<{ isClaimed: boolean; hasOwner?:boolean }>({
    queryKey: ['/api/specialists', specialistId, 'claim-status'],
    queryFn: async () => {
      const res = await fetch(`/api/specialists/${specialistId}/claim-status`);
      if (!res.ok) return { isClaimed: true };
      return res.json();
    },
    enabled: specialistId !== null && specialistId > 0,
  });

  const showClaimButton = specialistId !== null && claimStatus && (!claimStatus.isClaimed || (claimStatus.hasOwner && currentUser?.specialistId!==specialistId));

  const getDashboardLink = () => {
    if (currentUser?.role === 'admin') {
      return { href: "/admin-dashboard", icon: ShieldCheck, label: "Админ" };
    }
    if (currentUser?.role === 'specialist') {
      return { href: "/specialist-dashboard", icon: User, label: "Кабинет" };
    }
    return null;
  };

  const dashboardItem = getDashboardLink();

  const navItems = [
    { href: "/", icon: Home, label: "Главная" },
    ...(dashboardItem ? [dashboardItem] : []),
  ];

  return (
    <>
      <nav className="fixed bottom-0 left-0 right-0 z-50 bg-background/80 backdrop-blur-lg border-t border-white/5 pb-safe [transform:translate3d(0,0,0)] [-webkit-backface-visibility:hidden]">
        <div className="flex justify-around items-center h-16 max-w-md mx-auto px-4">
          {navItems.map((item) => {
            const isActive = location === item.href;
            return (
              <Link key={item.href} href={item.href}>
                <div 
                  className={cn(
                    "flex flex-col items-center justify-center space-y-1 w-16 h-full cursor-pointer transition-colors duration-200",
                    isActive ? "text-primary" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <item.icon 
                    className={cn(
                      "w-6 h-6 transition-transform duration-200",
                      isActive && "scale-110"
                    )} 
                    strokeWidth={isActive ? 2.5 : 2}
                  />
                  <span className="text-[10px] font-medium">{item.label}</span>
                </div>
              </Link>
            );
          })}

          {showClaimButton && (
            <Link
              href={loginUrl(getAttribution(), "claim", specialistId!)}
              onClick={() => trackEvent("claim_cta_click",{specialistId:specialistId!})}
              className="flex flex-col items-center justify-center space-y-1 w-16 h-full cursor-pointer transition-colors duration-200 text-muted-foreground hover:text-foreground"
              data-testid="button-claim-profile"
            >
              <UserCheck className="w-6 h-6" strokeWidth={2} />
              <span className="text-[10px] font-medium leading-tight text-center">Забрать управление{'\n'}профилем</span>
            </Link>
          )}

          {loading ? (
            <div className="flex flex-col items-center justify-center space-y-1 w-16 h-full text-muted-foreground">
              <LogIn className="w-6 h-6 opacity-30" strokeWidth={2} />
              <span className="text-[10px] font-medium opacity-30">Войти</span>
            </div>
          ) : authUser ? (
            <button
              onClick={handleLogout}
              className="flex flex-col items-center justify-center space-y-1 w-16 h-full cursor-pointer transition-colors duration-200 text-muted-foreground hover:text-foreground"
              data-testid="button-logout"
            >
              <LogOut className="w-6 h-6" strokeWidth={2} />
              <span className="text-[10px] font-medium">Выйти</span>
            </button>
          ) : (
            <Link
              href={loginUrl(getAttribution(), "nav")}
              onClick={() => {
                if (location !== "/specialists") return;
                const utm = getAttribution();
                trackEvent("login_click", { source: utm.source || "direct", metadata: { utm, page: "/specialists", placement: "login" } });
              }}
              className="flex flex-col items-center justify-center space-y-1 w-16 h-full cursor-pointer transition-colors duration-200 text-muted-foreground hover:text-foreground"
              data-testid="button-login"
            >
              <LogIn className="w-6 h-6" strokeWidth={2} />
              <span className="text-[10px] font-medium">Войти</span>
            </Link>
          )}
        </div>
      </nav>

    </>
  );
}
