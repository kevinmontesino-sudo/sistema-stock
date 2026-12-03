import { requerirPermiso } from "@/lib/seguridad/guardia";

// Checklist del Deposito: Deposito, admins y quien entra desde la ficha a separar.
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requerirPermiso("separar");
  return children;
}
