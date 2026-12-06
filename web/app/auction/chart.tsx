// The clearing price per checkpoint across the auction's blocks, as a step line, with the floor
// marked. Plain SVG drawn on the server: no charting library, no script.
import { q96ToNumber, q96ToPrice } from "@/lib/price";

const W = 720;
const H = 280;
const PAD = { left: 64, right: 16, top: 16, bottom: 28 };

export function PriceChart({
  checkpoints,
  startBlock,
  endBlock,
  head,
  floorQ96,
  unitDecimals,
  currencyDecimals,
  symbol,
}: {
  checkpoints: { block: bigint; priceQ96: bigint }[];
  startBlock: bigint;
  endBlock: bigint;
  head: bigint;
  floorQ96: bigint | null;
  unitDecimals: number;
  currencyDecimals: number;
  symbol: string;
}) {
  const price = (q: bigint) => q96ToNumber(q, unitDecimals, currencyDecimals);
  const last = head < endBlock ? head : endBlock;
  const points = checkpoints.filter((c) => c.block >= startBlock && c.block <= endBlock);
  const values = [...points.map((p) => price(p.priceQ96)), ...(floorQ96 !== null ? [price(floorQ96)] : [])];
  const top = Math.max(...values, 0) * 1.15 || 1;
  const bottom = 0;
  const span = Number(endBlock - startBlock) || 1;
  const x = (b: bigint) => PAD.left + (Number(b - startBlock) / span) * (W - PAD.left - PAD.right);
  const y = (v: number) => PAD.top + (1 - (v - bottom) / (top - bottom)) * (H - PAD.top - PAD.bottom);

  // A step line: each checkpoint's price holds until the next one, and the last until the head.
  let d = "";
  points.forEach((p, i) => {
    const px = x(p.block);
    const py = y(price(p.priceQ96));
    d += i === 0 ? `M${px},${py}` : `H${px}V${py}`;
  });
  if (points.length) d += `H${x(last)}`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => bottom + f * (top - bottom));
  const lastPoint = points.at(-1);

  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby="chart-title chart-desc">
        <title id="chart-title">Clearing price per checkpoint</title>
        <desc id="chart-desc">
          {points.length} checkpoints from block {startBlock.toString()} to {last.toString()}
          {lastPoint ? `; the latest clearing price is ${q96ToPrice(lastPoint.priceQ96, unitDecimals, currencyDecimals)} ${symbol} per unit` : ""}
          {floorQ96 !== null ? `; the floor is ${q96ToPrice(floorQ96, unitDecimals, currencyDecimals)}` : ""}.
        </desc>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} className="chart-grid" />
            <text x={PAD.left - 8} y={y(t)} className="chart-axis" textAnchor="end" dominantBaseline="middle">
              {t.toPrecision(3)}
            </text>
          </g>
        ))}
        <text x={PAD.left} y={H - 8} className="chart-axis">
          #{startBlock.toString()}
        </text>
        <text x={W - PAD.right} y={H - 8} className="chart-axis" textAnchor="end">
          #{endBlock.toString()}
        </text>
        {head > startBlock && head < endBlock ? <line x1={x(head)} x2={x(head)} y1={PAD.top} y2={H - PAD.bottom} className="chart-now" /> : null}
        {floorQ96 !== null ? (
          <g>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(price(floorQ96))} y2={y(price(floorQ96))} className="chart-floor" />
            <text x={W - PAD.right - 4} y={y(price(floorQ96)) - 6} className="chart-axis" textAnchor="end">
              floor
            </text>
          </g>
        ) : null}
        {d ? <path d={d} className="chart-line" /> : null}
        {lastPoint ? <circle cx={x(last)} cy={y(price(lastPoint.priceQ96))} r={4} className="chart-dot" /> : null}
      </svg>
      <figcaption className="muted small">
        {symbol} per unit, by block. {points.length ? `${points.length} checkpoints.` : "No checkpoint yet: the price has not moved from the start."}
      </figcaption>
    </figure>
  );
}
