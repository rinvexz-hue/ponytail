export function Stat({ label, value, positive, title }: { label: string; value: string; positive?: boolean; title?: string }) {
  return (
    <div className="flex min-w-[120px] flex-col gap-0.5" title={title}>
      <span className="font-mono text-[9px] tracking-wider text-slate-500">{label}</span>
      <span className={'font-mono text-sm font-bold ' + (positive === undefined ? 'text-slate-100' : positive ? 'text-profit' : 'text-loss')}>{value}</span>
    </div>
  )
}
