import type React from "react";
import {
  ArrowUpRight,
  ClipboardList,
  FileSpreadsheet,
  BarChart2,
  BookOpen,
  Award,
  Package,
  Users,
  Cpu,
} from "lucide-react";
import type { NavigationCard } from "@shared/schema";

const iconMap: Record<string, React.ComponentType<{ className?: string }>> = {
  "clipboard-list": ClipboardList,
  "file-spreadsheet": FileSpreadsheet,
  "bar-chart": BarChart2,
  "book-open": BookOpen,
  award: Award,
  package: Package,
  users: Users,
  cpu: Cpu,
};

const MAX_TILT_DEG = 6;

// Tilt the key toward the mouse. Touch/pen skip it (no hover on mobile).
// Writes CSS variables straight to the element so React doesn't re-render.
function handleTiltMove(e: React.PointerEvent<HTMLElement>) {
  if (e.pointerType !== "mouse") return;
  const el = e.currentTarget;
  const rect = el.getBoundingClientRect();
  const px = (e.clientX - rect.left) / rect.width - 0.5;
  const py = (e.clientY - rect.top) / rect.height - 0.5;
  el.style.setProperty("--rx", `${(-py * MAX_TILT_DEG).toFixed(2)}deg`);
  el.style.setProperty("--ry", `${(px * MAX_TILT_DEG).toFixed(2)}deg`);
}

function handleTiltLeave(e: React.PointerEvent<HTMLElement>) {
  e.currentTarget.style.setProperty("--rx", "0deg");
  e.currentTarget.style.setProperty("--ry", "0deg");
}

interface NavCardProps {
  card: NavigationCard;
}

function NavCardFace({ card, isDisabled }: { card: NavigationCard; isDisabled: boolean }) {
  const Icon = iconMap[card.icon] || ClipboardList;
  return (
    <div className="float-z flex h-full flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-4">
        <div className={`cap-3d flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl ${card.gradient}`}>
          <Icon className="relative z-10 h-7 w-7 text-white drop-shadow" aria-hidden="true" />
        </div>
        <span className="well-3d inline-flex items-center gap-2 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <span className={`led-3d ${isDisabled ? "led-off" : ""}`} aria-hidden="true" />
          {isDisabled ? "Coming Soon" : "Online"}
        </span>
      </div>
      <div className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-lg font-semibold leading-tight">
          {card.title}
          {!isDisabled && (
            <ArrowUpRight
              className="h-4 w-4 text-muted-foreground transition-transform duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-foreground"
              aria-hidden="true"
            />
          )}
        </h3>
        <p className="line-clamp-2 text-sm text-muted-foreground">{card.description}</p>
      </div>
    </div>
  );
}

function NavCard({ card }: NavCardProps) {
  const isDisabled = card.status === "coming_soon";

  if (isDisabled) {
    return (
      <div
        className="panel-3d select-none opacity-70"
        aria-disabled="true"
        role="article"
        data-testid={`card-nav-disabled-${card.id}`}
      >
        <NavCardFace card={card} isDisabled />
      </div>
    );
  }

  const isExternal = card.href.startsWith("http");

  return (
    <a
      href={card.href}
      target={isExternal ? "_blank" : undefined}
      rel={isExternal ? "noopener noreferrer" : undefined}
      onPointerMove={handleTiltMove}
      onPointerLeave={handleTiltLeave}
      className="key-3d tilt-3d group block h-full cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background"
      data-testid={`link-nav-${card.id}`}
    >
      <NavCardFace card={card} isDisabled={false} />
    </a>
  );
}

interface NavigationCardsProps {
  cards: NavigationCard[];
}

export function NavigationCards({ cards }: NavigationCardsProps) {
  return (
    <section className="space-y-6" aria-labelledby="quick-access-heading">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="led-3d" aria-hidden="true" />
          <h2 id="quick-access-heading" className="text-2xl font-semibold" data-testid="text-quick-access">
            Quick Access
          </h2>
        </div>
        <span className="well-3d px-3 py-1 font-mono text-xs text-muted-foreground">
          {cards.length} modules
        </span>
      </div>
      <div className="grid gap-x-5 gap-y-7 sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((card) => (
          <NavCard key={card.id} card={card} />
        ))}
      </div>
    </section>
  );
}
