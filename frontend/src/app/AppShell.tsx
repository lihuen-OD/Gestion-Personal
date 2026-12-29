import { Bell, ChevronRight, Menu, RefreshCcw, Settings, ShieldCheck, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { demoMode } from "../config/runtimeMode";
import { flattenNavigation, navigationForRole, type NavGroupItem, type NavLinkItem } from "./navigation";
import { confirmAction } from "../services/appDialog";
import { NOTIFICATIONS_POLL_INTERVAL_MS, workforceApiService } from "../services/api/workforceApiService";
import { startVisibleInterval } from "../utils/visibleInterval";

function isActivePath(pathname: string, href: string) {
  return pathname === href || (href !== "/" && pathname.startsWith(href));
}

function findActiveHref(pathname: string, hrefs: string[]): string | undefined {
  return hrefs
    .filter((href) => isActivePath(pathname, href))
    .reduce<string | undefined>((best, href) => (!best || href.length > best.length ? href : best), undefined);
}

function NavLink({ item, activeHref, onNavigate, nested = false }: { item: NavLinkItem; activeHref: string | undefined; onNavigate: () => void; nested?: boolean }) {
  const { Icon } = item;
  return (
    <Link className={`${item.href === activeHref ? "active" : ""} ${nested ? "nav-subitem" : ""}`} to={item.href} onClick={onNavigate}>
      <Icon size={18} />
      {item.label}
    </Link>
  );
}

function NavGroup({ item, activeHref, onNavigate }: { item: NavGroupItem; activeHref: string | undefined; onNavigate: () => void }) {
  const { Icon } = item;
  const active = item.items.some((child) => child.href === activeHref);
  return (
    <div className={`nav-group ${active ? "active" : ""}`}>
      <div className="nav-group-title">
        <Icon size={18} />
        <span>{item.label}</span>
      </div>
      <div className="nav-group-items">
        {item.items.map((child) => (
          <NavLink key={child.href} item={child} activeHref={activeHref} onNavigate={onNavigate} nested />
        ))}
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const location = useLocation();
  const navigate = useNavigate();
  const navItems = navigationForRole(user!.role);
  const flatNavItems = flattenNavigation(navItems);
  const activeHref = findActiveHref(location.pathname, flatNavItems.map((item) => item.href));
  const currentNav = flatNavItems.find((item) => item.href === activeHref);
  const topbarTitle = currentNav?.label || "Dashboard";
  const pageWrapRef = useRef<HTMLDivElement>(null);
  // Etapa 15M.14 (docs/PROJECT_UI_CONTEXT.md "Política de scroll vertical"):
  // `.page-wrap` es el único dueño del scroll vertical y, a diferencia de
  // `{children}`, nunca se desmonta entre rutas -- sin este reset, una
  // navegación (sidebar, Link, back/forward) podía "heredar" el scrollTop de
  // la pantalla anterior. Depender de que la próxima pantalla renderice
  // momentáneamente contenido más corto que el viewport (lo que a veces lo
  // dejaba en 0 por accidente) no es una garantía real. Política elegida:
  // cada nueva ruta abre arriba del todo; no hay restauración de posición
  // por ruta anterior porque nunca existió antes de esta etapa.
  useEffect(() => {
    pageWrapRef.current?.scrollTo(0, 0);
  }, [location.pathname]);
  useEffect(() => {
    let mounted = true;
    // Una respuesta pedida antes que la última aplicada no la pisa.
    let requested = 0;
    let applied = 0;
    const load = () => {
      const request = ++requested;
      return workforceApiService.unreadNotificationCount().then((count) => {
        if (!mounted || request < applied) return;
        applied = request;
        setUnreadNotifications(count);
      }).catch(() => undefined);
    };
    void load();
    // Con la pestaña oculta la campana no consulta; al volver, refresca en el acto.
    const stopPolling = startVisibleInterval(() => void load(), NOTIFICATIONS_POLL_INTERVAL_MS);
    window.addEventListener("app:notifications-changed", load);
    return () => { mounted = false; stopPolling(); window.removeEventListener("app:notifications-changed", load); };
  }, [user?.id]);
  const reset = async () => {
    if (!await confirmAction("Se eliminarán los cambios realizados en esta sesión de demostración.", { title: "Restablecer datos de demo", confirmLabel: "Restablecer", tone: "danger" })) return;
    const { resetDemoData } = await import("../services/storage");
    resetDemoData();
    navigate("/");
    window.location.reload();
  };

  return <div className="app-shell">
    <aside className={`sidebar ${open ? "open" : ""}`}>
      <div className="sidebar-brand"><div className="brand-mark small"><ShieldCheck size={15} /></div><div><b>Gestión Personal</b><small>Los O'Dwyer</small></div><button type="button" className="icon-button sidebar-close" aria-label="Cerrar menú de navegación" onClick={() => setOpen(false)}><X /></button></div>
      <nav>
        {navItems.map((item) =>
          item.type === "group" ? (
            <NavGroup key={item.label} item={item} activeHref={activeHref} onNavigate={() => setOpen(false)} />
          ) : (
            <NavLink key={item.href} item={item} activeHref={activeHref} onNavigate={() => setOpen(false)} />
          ),
        )}
      </nav>
      <div className="sidebar-bottom"><button className="sidebar-user-card" onClick={logout} title="Cerrar sesión"><span className="sidebar-avatar">{user!.name.split(" ").map((x) => x[0]).join("").slice(0, 2)}</span><span className="sidebar-user-text"><b>{user!.name}</b><small>{user!.role}</small></span><ChevronRight size={14} /></button>{demoMode ? <button className="sidebar-reset-action" onClick={reset} title="Resetear datos demo"><RefreshCcw size={14} /><span>Resetear datos demo</span></button> : null}</div>
    </aside>
    <section className="workspace">
      <header className="topbar"><button type="button" className="icon-button menu-toggle" aria-label="Abrir menú de navegación" aria-expanded={open} onClick={() => setOpen(true)}><Menu /></button><div className="topbar-title"><span>{topbarTitle}</span><small>Personal y Control Horario</small></div><div className="topbar-actions"><button className={`icon-button notification-button ${unreadNotifications ? "has-unread" : ""}`} title={unreadNotifications ? `${unreadNotifications} notificaci${unreadNotifications === 1 ? "ón" : "ones"} sin leer` : "No hay notificaciones sin leer"} aria-label="Abrir notificaciones" onClick={() => navigate("/notificaciones")}><Bell size={18} />{unreadNotifications ? <span className="notification-count">{unreadNotifications > 99 ? "99+" : unreadNotifications}</span> : null}</button><button type="button" className="icon-button" aria-label="Abrir configuración" onClick={() => navigate("/configuracion")}><Settings size={18} /></button><div className="user-chip"><span>{user!.name.split(" ").map((x) => x[0]).join("").slice(0, 2)}</span><div><b>{user!.name}</b><small>{user!.role}</small></div></div></div></header>
      <div className="page-wrap" ref={pageWrapRef}>{children}</div>
    </section>
  </div>;
}
