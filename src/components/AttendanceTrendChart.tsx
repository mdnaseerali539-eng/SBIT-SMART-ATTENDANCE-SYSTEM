import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { AlertTriangle, CheckCircle2, ShieldAlert, TrendingUp } from 'lucide-react';

export interface CalendarAttendancePoint {
  date: string; // YYYY-MM-DD
  status: 'present' | 'absent' | 'partial';
  sessions: number;
  present: number;
}

interface TrendDatum {
  dateStr: string;
  dateObj: Date;
  daySessions: number;
  dayPresent: number;
  dayStatus: 'present' | 'absent' | 'partial';
  cumSessions: number;
  cumPresent: number;
  cumPercentage: number;
  rolling7Percentage: number;
}

interface AttendanceTrendChartProps {
  calendar: CalendarAttendancePoint[];
  currentPercentage: number;
  presentSessions: number;
  totalSessions: number;
  semesterLabel?: string;
  viewingHistoricalSemester?: boolean;
  minEligiblePercent?: number;
  condonationPercent?: number;
}

function parseISTDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1, 12, 0, 0));
}

function formatShortDate(d: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
  }).format(d);
}

function formatFullDate(d: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

export const AttendanceTrendChart: React.FC<AttendanceTrendChartProps> = ({
  calendar,
  currentPercentage,
  presentSessions,
  totalSessions,
  semesterLabel,
  viewingHistoricalSemester = false,
  minEligiblePercent = 75,
  condonationPercent = 65,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [chartWidth, setChartWidth] = useState(680);
  const [metricMode, setMetricMode] = useState<'cumulative' | 'rolling'>('cumulative');
  const [rangeFilter, setRangeFilter] = useState<'all' | '30' | '14'>('all');
  const [hovered, setHovered] = useState<{
    datum: TrendDatum;
    x: number;
    y: number;
  } | null>(null);

  const allTrendData = useMemo<TrendDatum[]>(() => {
    const sorted = [...calendar]
      .filter((c) => c && c.date && c.sessions > 0)
      .sort((a, b) => a.date.localeCompare(b.date));

    let cumSessions = 0;
    let cumPresent = 0;
    const windowQueue: CalendarAttendancePoint[] = [];

    return sorted.map((item) => {
      cumSessions += item.sessions;
      cumPresent += item.present;
      windowQueue.push(item);
      if (windowQueue.length > 7) {
        windowQueue.shift();
      }
      const winSessions = windowQueue.reduce((acc, x) => acc + x.sessions, 0);
      const winPresent = windowQueue.reduce((acc, x) => acc + x.present, 0);

      return {
        dateStr: item.date,
        dateObj: parseISTDate(item.date),
        daySessions: item.sessions,
        dayPresent: item.present,
        dayStatus: item.status,
        cumSessions,
        cumPresent,
        cumPercentage: Math.round((cumPresent / cumSessions) * 10000) / 100,
        rolling7Percentage:
          winSessions > 0 ? Math.round((winPresent / winSessions) * 10000) / 100 : 0,
      };
    });
  }, [calendar]);

  const visibleData = useMemo(() => {
    if (rangeFilter === 'all') return allTrendData;
    const count = rangeFilter === '14' ? 14 : 30;
    return allTrendData.slice(-count);
  }, [allTrendData, rangeFilter]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateWidth = () => {
      const next = Math.max(300, Math.floor(el.clientWidth));
      setChartWidth(next);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hasData = totalSessions > 0 && visibleData.length > 0;
  const effectivePct = hasData
    ? allTrendData[allTrendData.length - 1]?.cumPercentage ?? currentPercentage
    : currentPercentage;

  const eligibility = useMemo(() => {
    if (totalSessions <= 0) {
      return {
        tier: 'no_data' as const,
        label: 'No Completed Sessions Yet',
        accentHex: '#475569',
        guidance: `Maintain at least ${minEligiblePercent}% attendance across the semester to stay eligible for university exams.`,
      };
    }

    if (effectivePct >= minEligiblePercent) {
      const safeMissable = Math.max(
        0,
        Math.floor((presentSessions - (minEligiblePercent / 100) * totalSessions) / (minEligiblePercent / 100))
      );
      return {
        tier: 'eligible' as const,
        label: 'Eligible (Safe Standing)',
        accentHex: '#059669',
        guidance:
          safeMissable > 0
            ? `Above the ${minEligiblePercent}% requirement. Buffer: ${safeMissable} session${safeMissable === 1 ? '' : 's'} can be missed while staying ≥ ${minEligiblePercent}%.`
            : `Exactly on the ${minEligiblePercent}% threshold. Attend the next session to build a safety buffer.`,
      };
    }

    const neededFor75 = Math.max(
      1,
      Math.ceil(
        ((minEligiblePercent / 100) * totalSessions - presentSessions) /
          (1 - minEligiblePercent / 100)
      )
    );

    if (effectivePct >= condonationPercent) {
      return {
        tier: 'condonation' as const,
        label: 'Condonation Zone (Below 75%)',
        accentHex: '#d97706',
        guidance: `Attend the next ${neededFor75} consecutive session${neededFor75 === 1 ? '' : 's'} to reach ${minEligiblePercent}% full eligibility.`,
      };
    }

    const neededFor65 = Math.max(
      1,
      Math.ceil(
        ((condonationPercent / 100) * totalSessions - presentSessions) /
          (1 - condonationPercent / 100)
      )
    );
    return {
      tier: 'detention' as const,
      label: 'Detention Risk (Below 65%)',
      accentHex: '#dc2626',
      guidance: `Attend ${neededFor65} consecutive session${neededFor65 === 1 ? '' : 's'} to reach ${condonationPercent}% condonation, or ${neededFor75} to reach ${minEligiblePercent}%.`,
    };
  }, [totalSessions, effectivePct, presentSessions, minEligiblePercent, condonationPercent]);

  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const svg = d3.select(svgEl);
    svg.selectAll('*').remove();

    if (!hasData) return;

    const width = chartWidth;
    const height = 250;
    const margin = { top: 18, right: 20, bottom: 32, left: 42 };
    const innerW = Math.max(120, width - margin.left - margin.right);
    const innerH = Math.max(100, height - margin.top - margin.bottom);

    svg.attr('viewBox', `0 0 ${width} ${height}`).attr('width', width).attr('height', height);

    const defs = svg.append('defs');
    const areaGrad = defs
      .append('linearGradient')
      .attr('id', 'sbit-attendance-area-grad')
      .attr('x1', '0%')
      .attr('y1', '0%')
      .attr('x2', '0%')
      .attr('y2', '100%');
    areaGrad
      .append('stop')
      .attr('offset', '0%')
      .attr('stop-color', eligibility.accentHex)
      .attr('stop-opacity', 0.24);
    areaGrad
      .append('stop')
      .attr('offset', '100%')
      .attr('stop-color', eligibility.accentHex)
      .attr('stop-opacity', 0.02);

    const g = svg.append('g').attr('transform', `translate(${margin.left},${margin.top})`);

    const xDomainDates = visibleData.map((d) => d.dateObj);
    const minDate = xDomainDates[0];
    const maxDate = xDomainDates[xDomainDates.length - 1];
    const xStart =
      minDate.getTime() === maxDate.getTime()
        ? new Date(minDate.getTime() - 12 * 3600 * 1000)
        : minDate;
    const xEnd =
      minDate.getTime() === maxDate.getTime()
        ? new Date(maxDate.getTime() + 12 * 3600 * 1000)
        : maxDate;

    const xScale = d3.scaleTime().domain([xStart, xEnd]).range([0, innerW]);
    const yScale = d3.scaleLinear().domain([0, 100]).range([innerH, 0]);

    // Eligibility zone background bands
    g.append('rect')
      .attr('x', 0)
      .attr('y', yScale(100))
      .attr('width', innerW)
      .attr('height', yScale(minEligiblePercent) - yScale(100))
      .attr('fill', 'rgba(16, 185, 129, 0.055)');

    g.append('rect')
      .attr('x', 0)
      .attr('y', yScale(minEligiblePercent))
      .attr('width', innerW)
      .attr('height', yScale(condonationPercent) - yScale(minEligiblePercent))
      .attr('fill', 'rgba(245, 158, 11, 0.065)');

    g.append('rect')
      .attr('x', 0)
      .attr('y', yScale(condonationPercent))
      .attr('width', innerW)
      .attr('height', yScale(0) - yScale(condonationPercent))
      .attr('fill', 'rgba(239, 68, 68, 0.04)');

    // Horizontal gridlines
    const yTicks = [0, 25, 50, condonationPercent, minEligiblePercent, 100];
    g.selectAll('.y-grid')
      .data(yTicks)
      .enter()
      .append('line')
      .attr('x1', 0)
      .attr('x2', innerW)
      .attr('y1', (t) => yScale(t))
      .attr('y2', (t) => yScale(t))
      .attr('stroke', (t) =>
        t === minEligiblePercent
          ? '#059669'
          : t === condonationPercent
            ? '#d97706'
            : '#e2e8f0'
      )
      .attr('stroke-width', (t) =>
        t === minEligiblePercent || t === condonationPercent ? 1.4 : 1
      )
      .attr('stroke-dasharray', (t) =>
        t === minEligiblePercent || t === condonationPercent ? '5,4' : '2,3'
      );

    // Threshold callout labels
    g.append('text')
      .attr('x', innerW - 4)
      .attr('y', yScale(minEligiblePercent) - 5)
      .attr('text-anchor', 'end')
      .attr('fill', '#047857')
      .attr('font-size', '10px')
      .attr('font-weight', '600')
      .text(`${minEligiblePercent}% Eligible`);

    g.append('text')
      .attr('x', innerW - 4)
      .attr('y', yScale(condonationPercent) + 12)
      .attr('text-anchor', 'end')
      .attr('fill', '#b45309')
      .attr('font-size', '10px')
      .attr('font-weight', '600')
      .text(`${condonationPercent}% Condonation Min`);

    // Y-Axis
    const yAxis = d3
      .axisLeft(yScale)
      .tickValues([0, 25, 50, condonationPercent, minEligiblePercent, 100])
      .tickFormat((d) => `${d}%`)
      .tickSize(0)
      .tickPadding(8);

    const yAxisGroup = g.append('g').call(yAxis);
    yAxisGroup.select('.domain').remove();
    yAxisGroup
      .selectAll('text')
      .attr('fill', '#64748b')
      .attr('font-size', '10px')
      .style('font-variant-numeric', 'tabular-nums');

    // X-Axis
    const maxTicks = Math.max(2, Math.min(visibleData.length, Math.floor(innerW / 86)));
    const xAxis = d3
      .axisBottom(xScale)
      .ticks(maxTicks)
      .tickFormat((d) => formatShortDate(d as Date))
      .tickSize(4)
      .tickPadding(6);

    const xAxisGroup = g
      .append('g')
      .attr('transform', `translate(0,${innerH})`)
      .call(xAxis);
    xAxisGroup.select('.domain').attr('stroke', '#cbd5e1');
    xAxisGroup.selectAll('.tick line').attr('stroke', '#cbd5e1');
    xAxisGroup.selectAll('text').attr('fill', '#64748b').attr('font-size', '10px');

    const getVal = (d: TrendDatum) =>
      metricMode === 'rolling' ? d.rolling7Percentage : d.cumPercentage;

    // Area & Line
    const areaGen = d3
      .area<TrendDatum>()
      .x((d) => xScale(d.dateObj))
      .y0(innerH)
      .y1((d) => yScale(getVal(d)))
      .curve(d3.curveMonotoneX);

    const lineGen = d3
      .line<TrendDatum>()
      .x((d) => xScale(d.dateObj))
      .y((d) => yScale(getVal(d)))
      .curve(d3.curveMonotoneX);

    g.append('path')
      .datum(visibleData)
      .attr('fill', 'url(#sbit-attendance-area-grad)')
      .attr('d', areaGen);

    g.append('path')
      .datum(visibleData)
      .attr('fill', 'none')
      .attr('stroke', eligibility.accentHex)
      .attr('stroke-width', 2.5)
      .attr('stroke-linecap', 'round')
      .attr('d', lineGen);

    // Day status dots along the curve
    const dotRadius = visibleData.length > 35 ? 2.5 : 3.5;
    g.selectAll('.trend-dot')
      .data(visibleData)
      .enter()
      .append('circle')
      .attr('cx', (d) => xScale(d.dateObj))
      .attr('cy', (d) => yScale(getVal(d)))
      .attr('r', dotRadius)
      .attr('fill', (d) =>
        d.dayStatus === 'present'
          ? '#059669'
          : d.dayStatus === 'partial'
            ? '#d97706'
            : '#dc2626'
      )
      .attr('stroke', '#ffffff')
      .attr('stroke-width', 1.25);

    // Crosshair group for interactive hover
    const focusGroup = g.append('g').style('display', 'none');
    const focusLine = focusGroup
      .append('line')
      .attr('y1', 0)
      .attr('y2', innerH)
      .attr('stroke', '#64748b')
      .attr('stroke-width', 1)
      .attr('stroke-dasharray', '3,3');

    const focusCircle = focusGroup
      .append('circle')
      .attr('r', 5.5)
      .attr('fill', eligibility.accentHex)
      .attr('stroke', '#ffffff')
      .attr('stroke-width', 2);

    const bisectDate = d3.bisector<TrendDatum, Date>((d) => d.dateObj).left;

    const handlePointerMove = (clientX: number) => {
      const rect = svgEl.getBoundingClientRect();
      const relX = Math.max(0, Math.min(innerW, clientX - rect.left - margin.left));
      const xDate = xScale.invert(relX);
      const idx = bisectDate(visibleData, xDate, 1);
      const d0 = visibleData[idx - 1];
      const d1 = visibleData[idx];
      let target = d0;
      if (d0 && d1) {
        target =
          xDate.getTime() - d0.dateObj.getTime() > d1.dateObj.getTime() - xDate.getTime()
            ? d1
            : d0;
      } else if (!target) {
        target = d1;
      }
      if (!target) return;

      const px = xScale(target.dateObj);
      const py = yScale(getVal(target));
      focusGroup.style('display', null);
      focusLine.attr('x1', px).attr('x2', px);
      focusCircle.attr('cx', px).attr('cy', py);

      setHovered({
        datum: target,
        x: px + margin.left,
        y: py + margin.top,
      });
    };

    g.append('rect')
      .attr('width', innerW)
      .attr('height', innerH)
      .attr('fill', 'transparent')
      .style('cursor', 'crosshair')
      .on('mousemove', (event: MouseEvent) => {
        handlePointerMove(event.clientX);
      })
      .on('touchmove', (event: TouchEvent) => {
        if (event.touches[0]) {
          handlePointerMove(event.touches[0].clientX);
        }
      })
      .on('mouseleave', () => {
        focusGroup.style('display', 'none');
        setHovered(null);
      });
  }, [
    chartWidth,
    visibleData,
    hasData,
    metricMode,
    eligibility.accentHex,
    minEligiblePercent,
    condonationPercent,
  ]);

  return (
    <div className="bg-white/80 backdrop-blur-[2px] border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-slate-700" />
            <h3 className="text-base font-bold text-slate-900">
              {viewingHistoricalSemester
                ? 'Selected Semester Attendance Trend & Eligibility'
                : 'Semester Attendance Trend & Eligibility Tracker'}
            </h3>
          </div>
          <p className="text-xs text-slate-500">
            {semesterLabel ? `${semesterLabel} · ` : ''}
            Tracks your cumulative running attendance percentage against the {minEligiblePercent}% exam eligibility and {condonationPercent}% condonation limits.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            <button
              type="button"
              onClick={() => setMetricMode('cumulative')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                metricMode === 'cumulative'
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Cumulative %
            </button>
            <button
              type="button"
              onClick={() => setMetricMode('rolling')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                metricMode === 'rolling'
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              7-Day Rolling %
            </button>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            {(
              [
                { id: 'all', label: 'All Sem' },
                { id: '30', label: '30 Days' },
                { id: '14', label: '14 Days' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setRangeFilter(opt.id)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  rangeFilter === opt.id
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Eligibility Status Summary Strip */}
      <div
        className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs ${
          eligibility.tier === 'eligible'
            ? 'border-emerald-200 bg-emerald-50/70 text-emerald-950'
            : eligibility.tier === 'condonation'
              ? 'border-amber-200 bg-amber-50/80 text-amber-950'
              : eligibility.tier === 'detention'
                ? 'border-red-200 bg-red-50/80 text-red-950'
                : 'border-slate-200 bg-slate-50 text-slate-700'
        }`}
      >
        <div className="flex items-start gap-2.5">
          {eligibility.tier === 'eligible' ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
          ) : eligibility.tier === 'condonation' ? (
            <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
          ) : eligibility.tier === 'detention' ? (
            <ShieldAlert className="h-4 w-4 text-red-700 shrink-0 mt-0.5" />
          ) : (
            <TrendingUp className="h-4 w-4 text-slate-500 shrink-0 mt-0.5" />
          )}
          <div>
            <div className="font-bold">
              {eligibility.label}
              {totalSessions > 0 ? ` · ${effectivePct}% (${presentSessions}/${totalSessions} sessions)` : ''}
            </div>
            <div className="opacity-90 mt-0.5">{eligibility.guidance}</div>
          </div>
        </div>

        <div className="flex items-center gap-3 text-[11px] font-medium text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-600" />
            Present Day
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-amber-600" />
            Partial
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-red-600" />
            Absent Day
          </span>
        </div>
      </div>

      {/* D3 Chart Container */}
      <div ref={containerRef} className="relative w-full">
        {!hasData ? (
          <div className="h-44 rounded-lg border border-dashed border-slate-200 bg-slate-50/70 flex flex-col items-center justify-center text-center px-4 text-xs text-slate-500 gap-1">
            <span className="font-semibold text-slate-700">
              No completed sessions recorded yet for this semester
            </span>
            <span>
              Your daily attendance trajectory and {minEligiblePercent}% exam eligibility trend will appear here automatically once sessions complete.
            </span>
          </div>
        ) : (
          <>
            <svg
              ref={svgRef}
              className="w-full h-[250px] overflow-visible select-none"
              role="img"
              aria-label="Semester attendance percentage trend chart"
            />
            {hovered && (
              <div
                className="pointer-events-none absolute z-10 rounded-lg border border-slate-200 bg-white/98 shadow-md px-3 py-2 text-[11px] text-slate-800 w-52"
                style={{
                  left: Math.min(Math.max(8, hovered.x + 12), Math.max(8, chartWidth - 216)),
                  top: Math.max(8, Math.min(hovered.y - 44, 150)),
                }}
              >
                <div className="font-bold text-slate-900">
                  {formatFullDate(hovered.datum.dateObj)}
                </div>
                <div className="mt-1 space-y-0.5 font-mono-tabular">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Cumulative:</span>
                    <span className="font-bold text-slate-900">
                      {hovered.datum.cumPercentage}% ({hovered.datum.cumPresent}/{hovered.datum.cumSessions})
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">7-Day Rolling:</span>
                    <span className="font-semibold text-slate-800">
                      {hovered.datum.rolling7Percentage}%
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Day Sessions:</span>
                    <span
                      className={`font-semibold capitalize ${
                        hovered.datum.dayStatus === 'present'
                          ? 'text-emerald-700'
                          : hovered.datum.dayStatus === 'partial'
                            ? 'text-amber-700'
                            : 'text-red-700'
                      }`}
                    >
                      {hovered.datum.dayPresent}/{hovered.datum.daySessions} ({hovered.datum.dayStatus})
                    </span>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
