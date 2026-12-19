import PayoutRound from "@/components/PayoutRound";

export const metadata = { title: "Payout round · bullet" };

export default function RoundPage() {
  return (
    <div className="mx-auto max-w-sm space-y-4">
      <h1 className="text-3xl font-bold tracking-tight">Payout round</h1>
      <PayoutRound />
    </div>
  );
}
