import PoolWallet from "@/components/PoolWallet";

export const metadata = { title: "Private balance · bullet" };

export default function PoolPage() {
  return (
    <div className="mx-auto max-w-sm space-y-4">
      <h1 className="text-3xl font-bold tracking-tight">Private balance</h1>
      <PoolWallet />
    </div>
  );
}
