import { requerirPermiso } from "@/lib/seguridad/guardia";

export default async function Layout({ children }: { children: React.ReactNode }) {
  await requerirPermiso("vender");
  return children;
}
