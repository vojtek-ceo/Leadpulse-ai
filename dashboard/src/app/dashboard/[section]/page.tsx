import DashboardPage from "../page";

export default async function SectionPage({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const { section } = await params;
  const allowed = new Set(["live-calls", "leads", "conversations", "playground", "test-center", "analytics", "settings"]);
  if (!allowed.has(section)) return <DashboardPage section="/dashboard" />;
  return <DashboardPage section={`/dashboard/${section}`} />;
}
