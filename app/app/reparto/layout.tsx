import { requerirPermiso } from "@/lib/seguridad/guardia";

// Checklist del Deposito: solo Deposito y admins.
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requerirPermiso("cancelar_envio");
  return children;
}
