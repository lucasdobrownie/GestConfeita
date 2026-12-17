import { LoginForm } from "@/components/AuthForms";
import { safeNextPath } from "@/lib/auth/config";
export const dynamic = "force-dynamic";
export default async function Page(
  { searchParams }: { searchParams: Promise<{ next?: string }> },
) {
  const { next } = await searchParams;
  return <LoginForm next={safeNextPath(next)} />;
}
