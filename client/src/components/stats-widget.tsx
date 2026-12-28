import { Skeleton } from "@/components/ui/skeleton";
import { 
  FolderKanban, 
  Users, 
  TrendingUp, 
  Activity,
  type LucideIcon 
} from "lucide-react";
import type { DashboardStats } from "@shared/schema";

interface StatCardProps {
  title: string;
  value: number | string;
  icon: LucideIcon;
  trend?: string;
  trendUp?: boolean;
  color: string;
}

function StatCard({ title, value, icon: Icon, trend, trendUp, color }: StatCardProps) {
  return (
    <div className="panel-3d p-5" data-testid={`card-stat-${title.toLowerCase().replace(/\s+/g, "-")}`}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-muted-foreground">{title}</p>
        <div className={`cap-3d flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${color}`}>
          <Icon className="relative z-10 h-5 w-5 text-white" aria-hidden="true" />
        </div>
      </div>
      <div className="readout-3d mt-4 px-3 py-2">
        <p className="text-3xl font-bold tracking-tight tabular-nums">{value}</p>
      </div>
      {trend && (
        <p className={`mt-3 text-xs font-medium ${trendUp ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}`}>
          {trend}
        </p>
      )}
    </div>
  );
}

function StatCardSkeleton() {
  return (
    <div className="panel-3d p-5">
      <div className="flex items-center justify-between gap-3">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-10 w-10 rounded-xl" />
      </div>
      <Skeleton className="mt-4 h-12 w-full rounded-[0.625rem]" />
      <Skeleton className="mt-3 h-3 w-20" />
    </div>
  );
}

interface StatsGridProps {
  stats: DashboardStats | undefined;
  isLoading: boolean;
}

export function StatsGrid({ stats, isLoading }: StatsGridProps) {
  if (isLoading) {
    return (
      <div className="grid grid-cols-2 gap-x-4 gap-y-6 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <StatCardSkeleton key={i} />
        ))}
      </div>
    );
  }

  const statItems = [
    {
      title: "Total Projects",
      value: stats?.totalProjects ?? 0,
      icon: FolderKanban,
      trend: "+12% from last month",
      trendUp: true,
      color: "bg-blue-500",
    },
    {
      title: "Active Members",
      value: stats?.activeMembers ?? 0,
      icon: Users,
      trend: "+3 new this week",
      trendUp: true,
      color: "bg-emerald-500",
    },
    {
      title: "Completion Rate",
      value: `${stats?.completionRate ?? 0}%`,
      icon: TrendingUp,
      trend: "+5% improvement",
      trendUp: true,
      color: "bg-violet-500",
    },
    {
      title: "Recent Activities",
      value: stats?.recentActivities ?? 0,
      icon: Activity,
      trend: "Last 24 hours",
      trendUp: true,
      color: "bg-amber-500",
    },
  ];

  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-6 lg:grid-cols-4">
      {statItems.map((stat) => (
        <StatCard key={stat.title} {...stat} />
      ))}
    </div>
  );
}
