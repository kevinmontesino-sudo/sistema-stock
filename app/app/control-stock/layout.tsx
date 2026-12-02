import { requerirPermiso } from "@/lib/seguridad/guardia";

export default async function Layout({ children }: { children: React.ReactNode }) {
  await requerirPermiso("control_stock");
  return children;
}
