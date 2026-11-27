/** Gráficos SVG propios (sin librerías). */

export function Sparkline({ values, color = 'var(--brand)', max }: { values: number[]; color?: string; max?: number }) {
  if (values.length < 2) return <svg className="spark" aria-hidden="true" />;
  const w = 200;
  const h = 46;
  const top = max ?? Math.max(...values, 1);
  const pts = values.map((v, i) => [(i / (values.length - 1)) * w, h - 2 - (Math.min(v, top) / top) * (h - 4)] as const);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`${line} L${w},${h} L0,${h} Z`} fill={color} opacity={0.12} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.8} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export interface Series {
  label: string;
  color: string;
  values: number[];
}

/** Gráfico de líneas con ejes simples y leyenda. */
export function LineChart({ series, labels, max, format }: { series: Series[]; labels: string[]; max?: number; format: (v: number) => string }) {
  const w = 640;
  const h = 180;
  const padL = 56;
  const padB = 22;
  const n = labels.length;
  const top = max ?? Math.max(1, ...series.flatMap((s) => s.values));
  const x = (i: number) => padL + (n <= 1 ? 0 : (i / (n - 1)) * (w - padL - 8));
  const y = (v: number) => 8 + (1 - Math.min(v, top) / top) * (h - padB - 8);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const step = Math.max(1, Math.floor(n / 6));
  return (
    <div>
      <svg className="chart" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={series.map((s) => s.label).join(', ')}>
        {ticks.map((t) => (
          <g key={t}>
            <line className="chart__grid" x1={padL} x2={w - 8} y1={y(top * t)} y2={y(top * t)} />
            <text x={padL - 6} y={y(top * t) + 3} textAnchor="end">
              {format(top * t)}
            </text>
          </g>
        ))}
        {labels.map((l, i) =>
          i % step === 0 ? (
            <text key={i} x={x(i)} y={h - 6} textAnchor="middle">
              {l}
            </text>
          ) : null,
        )}
        {series.map((s) =>
          s.values.length > 1 ? (
            <path
              key={s.label}
              d={s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}
              fill="none"
              stroke={s.color}
              strokeWidth={1.8}
            />
          ) : null,
        )}
      </svg>
      <div className="row small muted">
        {series.map((s) => (
          <span key={s.label} className="row" style={{ gap: 6 }}>
            <span style={{ width: 10, height: 3, background: s.color, display: 'inline-block', borderRadius: 2 }} />
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}
