import { Box, Flex, Subheading } from '@contentful/f36-components';
import { useMemo, type ReactNode } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts';
import { eventsPerDay, topBy, type AuditEvent } from '../lib/events';

// Colors below are the reference categorical palette from the dataviz skill
// (references/palette.md), validated with scripts/validate_palette.js for
// this light surface: `node validate_palette.js "#2a78d6,#4a3aa7" --mode light`
// -> lightness band PASS, chroma floor PASS, CVD separation PASS (worst
// adjacent ΔE 16.6 deutan / 32.6 normal), contrast vs surface PASS (both
// >= 3:1). Each chart below is an independent single-series chart, so per
// the skill's color formula a lone series needs no legend — the card title
// already names it.
const LINE = '#2a78d6'; // categorical slot 1 (blue)
const BAR_A = '#2a78d6'; // categorical slot 1 (blue) — Top actors
const BAR_B = '#4a3aa7'; // categorical slot 5 (violet) — Actions

// Chart chrome & ink tokens (dataviz skill, references/palette.md), tuned
// for this app's light-only Contentful surface.
const GRIDLINE = '#e1e0d9';
const AXIS_LINE = '#c3c2b7';
const AXIS_TICK = '#898781';
const SURFACE = '#fcfcfb';
const INK_PRIMARY = '#0b0b0b';
const CURSOR_WASH = 'rgba(11,11,11,0.04)';

const tooltipContentStyle: React.CSSProperties = {
  background: SURFACE,
  border: '1px solid rgba(11,11,11,0.10)',
  borderRadius: 6,
  padding: '6px 10px',
  boxShadow: '0 2px 6px rgba(11,11,11,0.08)',
};

/**
 * A minimal custom tooltip that follows the dataviz skill's interaction
 * guidance: values lead (bold, high-contrast) and the label follows
 * (secondary, muted); the series is keyed with a short line stroke rather
 * than a filled box.
 */
const makeTooltip =
  (color: string) =>
  ({ active, payload, label }: TooltipContentProps) => {
    if (!active || !payload?.length) return null;
    return (
      <div style={tooltipContentStyle}>
        <Flex alignItems="center" gap="spacingXs">
          <span style={{ display: 'inline-block', width: 10, height: 2, background: color, borderRadius: 1 }} />
          <strong style={{ color: INK_PRIMARY, fontSize: 13 }}>{payload[0]?.value}</strong>
        </Flex>
        <div style={{ color: AXIS_TICK, fontSize: 11, marginTop: 2 }}>{label}</div>
      </div>
    );
  };

const Card = ({ title, children }: { title: string; children: ReactNode }) => (
  <Box
    padding="spacingM"
    style={{ border: '1px solid rgba(11,11,11,0.10)', borderRadius: 6, flex: '1 1 320px', minWidth: 320 }}
  >
    <Subheading marginBottom="spacingS">{title}</Subheading>
    <div style={{ width: '100%', height: 220 }}>{children}</div>
  </Box>
);

export const ChartsPanel = ({ events }: { events: AuditEvent[] }) => {
  // Memoized: events can be thousands and the parent re-renders on filter typing.
  const perDay = useMemo(() => eventsPerDay(events), [events]);
  const topActors = useMemo(() => topBy(events, (e) => e.actorName, 8), [events]);
  const topActions = useMemo(() => topBy(events, (e) => e.activity, 8), [events]);

  return (
    <Flex gap="spacingM" flexWrap="wrap">
      <Card title="Events over time">
        <ResponsiveContainer>
          <LineChart data={perDay} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
            <CartesianGrid stroke={GRIDLINE} vertical={false} />
            <XAxis
              dataKey="date"
              tick={{ fontSize: 11, fill: AXIS_TICK }}
              axisLine={{ stroke: AXIS_LINE }}
              tickLine={false}
            />
            <YAxis
              allowDecimals={false}
              tick={{ fontSize: 11, fill: AXIS_TICK }}
              axisLine={{ stroke: AXIS_LINE }}
              tickLine={false}
            />
            <Tooltip content={makeTooltip(LINE)} cursor={{ stroke: AXIS_LINE, strokeWidth: 1 }} />
            <Line
              type="monotone"
              dataKey="count"
              stroke={LINE}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 5, fill: LINE, stroke: SURFACE, strokeWidth: 2 }}
            />
          </LineChart>
        </ResponsiveContainer>
      </Card>
      <Card title="Top actors">
        <ResponsiveContainer>
          <BarChart data={topActors} layout="vertical" margin={{ top: 8, right: 8, left: 24 }}>
            <CartesianGrid stroke={GRIDLINE} horizontal={false} />
            <XAxis
              type="number"
              allowDecimals={false}
              tick={{ fontSize: 11, fill: AXIS_TICK }}
              axisLine={{ stroke: AXIS_LINE }}
              tickLine={false}
            />
            <YAxis
              type="category"
              dataKey="name"
              width={120}
              tick={{ fontSize: 11, fill: AXIS_TICK }}
              axisLine={{ stroke: AXIS_LINE }}
              tickLine={false}
            />
            <Tooltip content={makeTooltip(BAR_A)} cursor={{ fill: CURSOR_WASH }} />
            <Bar dataKey="count" fill={BAR_A} radius={[0, 4, 4, 0]} maxBarSize={24} />
          </BarChart>
        </ResponsiveContainer>
      </Card>
      <Card title="Actions">
        <ResponsiveContainer>
          <BarChart data={topActions} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
            <CartesianGrid stroke={GRIDLINE} vertical={false} />
            <XAxis
              dataKey="name"
              tick={{ fontSize: 11, fill: AXIS_TICK }}
              axisLine={{ stroke: AXIS_LINE }}
              tickLine={false}
            />
            <YAxis
              allowDecimals={false}
              tick={{ fontSize: 11, fill: AXIS_TICK }}
              axisLine={{ stroke: AXIS_LINE }}
              tickLine={false}
            />
            <Tooltip content={makeTooltip(BAR_B)} cursor={{ fill: CURSOR_WASH }} />
            <Bar dataKey="count" fill={BAR_B} radius={[4, 4, 0, 0]} maxBarSize={24} />
          </BarChart>
        </ResponsiveContainer>
      </Card>
    </Flex>
  );
};
