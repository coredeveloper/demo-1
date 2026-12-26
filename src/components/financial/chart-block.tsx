"use client";

/*
 * Renders the agent's ```chart fenced-JSON spec with recharts.
 * Contract (from the system prompt): { type: bar|line|doughnut|horizontalBar,
 * title, labels[], datasets[{label, data[]}], source }. Invalid specs render
 * as plain code — graceful degradation, never a crash.
 */
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

const PALETTE = ["#0E5752", "#7B2D3F", "#B8862B", "#2E7D5B", "#2F7D78", "#9FB8B0", "#6B6F75", "#A06A2C"];
const GRID = "#E5E1D8";
// recharts wraps a text by the size in its style, so the size is not an attribute.
const TICK = { fill: "#6B6F75", style: { fontSize: 10 } } as const;

/** All locations are called "PruittHealth <line> — <place> [Illustrative]", so only the middle tells them apart. */
const shortName = (label: unknown) =>
  String(label).replace(/ \[Illustrative\]$/, "").replace(/^PruittHealth(?=.* [—–-] ) ([—–-] )?/, "");

/**
 * The two axes of a chart. Every bar and every point of a line shows its name, so names
 * under them are turned and long ones are cut. The tooltip has the whole name.
 */
const NUMBERS = { type: "number" } as const;
const NAMES = { type: "category", dataKey: "label", interval: 0, tickFormatter: shortName } as const;
const cutName = (label: unknown) => {
  const name = shortName(label);
  return name.length > 18 ? `${name.slice(0, 17).trimEnd()}…` : name;
};
const TURNED_NAMES = {
  ...NAMES,
  angle: -30,
  textAnchor: "end",
  height: 66,
  tickFormatter: cutName,
} as const;
/** The chat window has room for so many turned names. A longer line shows every second or third one. */
const MAX_NAMES = 9;

export type ChartSpec = {
  type: "bar" | "line" | "doughnut" | "horizontalBar";
  title?: string;
  labels: string[];
  datasets: { label?: string; data: number[] }[];
  source?: string;
};

export function parseChartSpec(raw: string): ChartSpec | null {
  try {
    const spec = JSON.parse(raw) as ChartSpec;
    if (!Array.isArray(spec.labels) || !Array.isArray(spec.datasets)) return null;
    return spec;
  } catch {
    return null;
  }
}

export function ChartBlock({ spec }: { spec: ChartSpec }) {
  const data = spec.labels.map((label, i) => {
    const row: Record<string, string | number> = { label };
    spec.datasets.forEach((ds, d) => {
      row[ds.label ?? `series-${d}`] = ds.data[i];
    });
    return row;
  });
  const seriesKeys = spec.datasets.map((ds, d) => ds.label ?? `series-${d}`);
  const showLegend = seriesKeys.length > 1 || spec.type === "doughnut";
  const isHorizontal = spec.type === "horizontalBar";
  const longestName = Math.max(0, ...spec.labels.map((label) => cutName(label).length));

  return (
    // Always as wide as the message. The fixed width is for a message whose text is very short.
    <div className="mt-2 w-72 min-w-full max-w-full rounded-lg border border-ph-gray-200 bg-ph-paper p-3">
      {spec.title && (
        <div className="mb-1 text-[11.5px] font-semibold text-ph-ink">{spec.title}</div>
      )}
      <div className="h-44">
        <ResponsiveContainer width="100%" height="100%">
          {spec.type === "doughnut" ? (
            <PieChart>
              <Pie
                data={data}
                dataKey={seriesKeys[0]}
                nameKey="label"
                innerRadius="55%"
                outerRadius="85%"
                stroke="#fff"
              >
                {data.map((_, i) => (
                  <Cell key={i} fill={PALETTE[i % PALETTE.length]} />
                ))}
              </Pie>
              <Tooltip contentStyle={{ fontSize: 11, borderRadius: 8, borderColor: GRID }} />
              <Legend wrapperStyle={{ fontSize: 10 }} iconSize={8} />
            </PieChart>
          ) : spec.type === "line" ? (
            // The first point is at the number axis, so only a long name needs more room at the left.
            <LineChart data={data} margin={{ top: 4, right: 4, left: Math.max(0, 5 * longestName - 64), bottom: 0 }}>
              <CartesianGrid stroke={GRID} vertical={false} />
              <XAxis
                {...TURNED_NAMES}
                height={Math.min(66, 18 + 3 * longestName)}
                interval={Math.floor((spec.labels.length - 1) / MAX_NAMES)}
                tick={TICK}
                axisLine={false}
                tickLine={false}
              />
              <YAxis tick={TICK} axisLine={false} tickLine={false} />
              <Tooltip contentStyle={{ fontSize: 11, borderRadius: 8, borderColor: GRID }} />
              {showLegend && <Legend wrapperStyle={{ fontSize: 10 }} iconSize={8} />}
              {seriesKeys.map((k, i) => (
                <Line key={k} dataKey={k} stroke={PALETTE[i % PALETTE.length]} strokeWidth={2} dot={{ r: 2 }} />
              ))}
            </LineChart>
          ) : (
            <BarChart
              data={data}
              layout={isHorizontal ? "vertical" : "horizontal"}
              margin={
                isHorizontal
                  ? { top: 0, right: 12, left: 8, bottom: 0 }
                  : { top: 4, right: 4, left: 12, bottom: 0 }
              }
            >
              <CartesianGrid stroke={GRID} vertical={isHorizontal} horizontal={!isHorizontal} />
              {/* Never in a fragment: recharts 2 does not look into fragments of React 19. */}
              <XAxis {...(isHorizontal ? NUMBERS : TURNED_NAMES)} tick={TICK} axisLine={false} tickLine={false} />
              <YAxis {...(isHorizontal ? { ...NAMES, width: 116 } : NUMBERS)} tick={TICK} axisLine={false} tickLine={false} />
              {/* Names of locations are long, so they wrap here. */}
              <Tooltip contentStyle={{ fontSize: 11, borderRadius: 8, borderColor: GRID, whiteSpace: "normal", maxWidth: 180 }} />
              {showLegend && <Legend wrapperStyle={{ fontSize: 10 }} iconSize={8} />}
              {seriesKeys.map((k, i) => (
                <Bar key={k} dataKey={k} fill={PALETTE[i % PALETTE.length]} radius={isHorizontal ? [0, 4, 4, 0] : [4, 4, 0, 0]} barSize={14} />
              ))}
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
      {spec.source && <div className="mt-1 text-[9.5px] text-ph-gray-400">{spec.source}</div>}
    </div>
  );
}
