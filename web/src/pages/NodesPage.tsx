import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { nodesApi, type CraftOption, type NodeItemStat, type NodeStat, type SellAdvice, type ZoneRate } from '../api.ts'
import { DataTable, type Column } from '../components/DataTable.tsx'
import { ItemName } from '../components/ItemName.tsx'
import { PriceTag } from '../components/PriceTag.tsx'
import { SellRate } from '../components/SellRate.tsx'
import { WEEK_TREND_HINT, WeekTrend } from '../components/WeekTrend.tsx'
import { EmptyState, ErrorState, LoadingState } from '../components/States.tsx'
import { formatCopperShort, formatDateTime, formatNumber } from '../format.ts'
import { useSkills } from '../profile.ts'
import { useUrlParam } from '../useUrlParam.ts'

// What each node type drops, from visits logged in game by the NodeLog addon
// (addon/NodeLog) and uploaded here. Worked out in server/src/nodes.ts.

const NODES_KEY = ['nodes']

export function NodesPage() {
  const nodes = useQuery({ queryKey: NODES_KEY, queryFn: nodesApi.stats, placeholderData: keepPreviousData })

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">Nodes</h1>
          <p className="text-sm text-zinc-500">
            What each node type drops and what a visit is worth at today's prices, from the NodeLog addon.
          </p>
        </div>
        <Upload />
      </div>

      {nodes.isPending ? (
        <LoadingState />
      ) : nodes.isError ? (
        <ErrorState error={nodes.error} />
      ) : nodes.data.nodes.length === 0 ? (
        <EmptyState title="No node visits yet">
          <p>
            Mine with the NodeLog addon enabled, then /reload or log out so WoW saves the log. Upload{' '}
            <code className="text-zinc-300">NodeLog.lua</code> from{' '}
            <code className="text-zinc-300">WTF\Account\&lt;account&gt;\SavedVariables</code> in your WoW folder.
          </p>
        </EmptyState>
      ) : (
        <>
          <p className="text-sm text-zinc-400">
            {formatNumber(nodes.data.visits)} visits logged
            {nodes.data.lastVisitAt !== null && <>, the last on {formatDateTime(nodes.data.lastVisitAt)}</>}.
          </p>
          {nodes.data.zoneRates.length > 0 && <ZoneRates zones={nodes.data.zoneRates} />}
          {nodes.data.selling.items.length > 0 && <Selling {...nodes.data.selling} />}
          {nodes.data.nodes.map((node) => (
            <Node key={`${node.kind}:${node.node}`} node={node} />
          ))}
          <p className="text-xs text-zinc-500">
            "Drops in" is the share of visits that gave the item at least once; the range after it is where the true
            rate probably lies (95%) and narrows as you log more visits. Value uses the cheapest listing now, after the{' '}
            {Math.round(nodes.data.ahCut * 100)}% auction house cut. Items not listed right now count as nothing.
          </p>
        </>
      )}
    </div>
  )
}

function Upload() {
  const client = useQueryClient()
  const upload = useMutation({
    mutationFn: async (file: File) => nodesApi.upload(await file.text()),
    onSuccess: () => client.invalidateQueries({ queryKey: NODES_KEY }),
  })

  return (
    <div className="flex max-w-xs flex-col items-end gap-1 text-right text-sm">
      <label
        className={[
          'rounded-md px-4 py-1.5 font-medium',
          upload.isPending
            ? 'cursor-default bg-zinc-800 text-zinc-500'
            : 'cursor-pointer bg-amber-500 text-zinc-950 hover:bg-amber-400',
        ].join(' ')}
      >
        {upload.isPending ? 'Uploading…' : 'Upload NodeLog.lua'}
        <input
          type="file"
          accept=".lua"
          className="hidden"
          disabled={upload.isPending}
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) upload.mutate(file)
            event.target.value = '' // so the same file can be picked again
          }}
        />
      </label>
      {upload.isError && <span className="text-red-400">{upload.error.message}</span>}
      {upload.isSuccess && <UploadResult {...upload.data} />}
    </div>
  )
}

function UploadResult({ visits, added, skipped }: { visits: number; added: number; skipped: number }) {
  const known = visits - added - skipped
  return (
    <span className="text-green-400">
      {added > 0 && `Added ${formatNumber(added)} new ${added === 1 ? 'visit' : 'visits'}. `}
      {known > 0 && `${formatNumber(known)} ${known === 1 ? 'was' : 'were'} already here. `}
      {visits === 0 && 'The file has no visits yet.'}
      {skipped > 0 ? (
        <span className="block text-amber-300">
          {formatNumber(skipped)} could not be read and were not saved. Keep the log in game (don't /nodelog clear).
        </span>
      ) : (
        visits > 0 && <span className="block text-xs text-zinc-500">Safe to /nodelog clear in game now.</span>
      )}
    </span>
  )
}

// Under this much logged time a zone's rate is mostly luck (one Arcane Crystal more or less).
const ROUGH_SECONDS = 30 * 60

// 2820 -> "47 min", 5820 -> "1 h 37 min"
function hoursAndMinutes(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60))
  const hours = Math.floor(minutes / 60)
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`
}

function ZoneRates({ zones }: { zones: ZoneRate[] }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium text-zinc-100">Gold per hour by zone</h2>
      <DataTable
        rows={zones}
        columns={ZONE_COLUMNS}
        rowKey={(zone) => zone.zone}
        initialSort={{ key: 'perHour', direction: 'desc' }}
      />
      <p className="text-xs text-zinc-500">
        A run is visits in one zone with no gap over 15 minutes; its time runs from the first tap to the last, plus one
        average gap for reaching the first node. Single visits can't be timed and are left out. At today's prices, so
        a zone with under 30 minutes logged is a rough guide.
      </p>
    </section>
  )
}

const ZONE_COLUMNS: Column<ZoneRate>[] = [
  {
    key: 'zone',
    header: 'Zone',
    render: (zone) => zone.zone,
    sortValue: (zone) => zone.zone,
  },
  {
    key: 'time',
    header: 'Time logged',
    align: 'right',
    render: (zone) => (
      <span className="tabular whitespace-nowrap">
        {hoursAndMinutes(zone.seconds)}
        <span className="block text-xs text-zinc-500">
          {formatNumber(zone.runs)} {zone.runs === 1 ? 'run' : 'runs'}, {formatNumber(zone.visits)} visits
          {zone.seconds < ROUGH_SECONDS && <span className="text-amber-300/80"> · rough</span>}
        </span>
      </span>
    ),
    sortValue: (zone) => zone.seconds,
  },
  {
    key: 'visitsPerHour',
    header: 'Visits an hour',
    align: 'right',
    render: (zone) => <span className="tabular">{zone.visitsPerHour.toFixed(1)}</span>,
    sortValue: (zone) => zone.visitsPerHour,
  },
  {
    key: 'perVisit',
    header: 'Value a visit',
    align: 'right',
    render: (zone) => <PriceTag copper={zone.valuePerVisit} />,
    sortValue: (zone) => zone.valuePerVisit,
  },
  {
    key: 'perHour',
    header: 'Per hour',
    title: 'At the cheapest listing now, after the auction house cut',
    align: 'right',
    render: (zone) => <PriceTag copper={zone.valuePerHour} />,
    sortValue: (zone) => zone.valuePerHour,
  },
]

// A UTC hour of today as local time, e.g. 7 -> "07:00" in winter in the UK.
function localHour(utcHour: number): string {
  const date = new Date()
  date.setUTCHours(utcHour % 24, 0, 0, 0)
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function Selling({ items, notListed }: { items: SellAdvice[]; notListed: string[] }) {
  // Every profession's crafts unless asked; the box only shows once professions are saved.
  const skills = useSkills()
  const [mine, setMine] = useUrlParam('mine')
  const onlyMine = skills.size > 0 && mine === '1'
  const rows = onlyMine
    ? items.map((item) => ({
        ...item,
        crafts: item.crafts.filter((option) => (skills.get(option.professionId) ?? 0) >= option.skill),
      }))
    : items

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-medium text-zinc-100">Selling what you mine</h2>
        {skills.size > 0 && (
          <label className="flex items-center gap-2 text-sm text-zinc-300">
            <input
              type="checkbox"
              checked={onlyMine}
              onChange={(event) => setMine(event.target.checked ? '1' : '')}
              className="accent-amber-500"
            />
            Only crafts my character can make
          </label>
        )}
      </div>
      <DataTable
        rows={rows}
        columns={SELL_COLUMNS}
        rowKey={(item) => item.itemId}
        initialSort={{ key: 'looted', direction: 'desc' }}
      />
      <p className="text-xs text-zinc-500">
        "List at" skips the cheapest units that usually sell within the hour, then undercuts the next price by a copper,
        never more than 10% above the cheapest. Dearest hours are your local time, shown only where the item has been
        dearer at the same time on both odd and even days over the last two weeks. "Or craft" compares making
        something from it, at today's prices after the cut and less any other materials, with selling it as it is, for
        every profession; hover for the runners-up.
        {notListed.length > 0 && <> Not listed right now: {notListed.join(', ')}.</>}
      </p>
    </section>
  )
}

const SELL_COLUMNS: Column<SellAdvice>[] = [
  {
    key: 'item',
    header: 'Item',
    render: (item) => <ItemName id={item.itemId} name={item.name} quality={item.quality} link={item.seen} />,
    sortValue: (item) => item.name,
  },
  {
    key: 'looted',
    header: 'Looted',
    title: 'How many you have looted in all the visits logged',
    align: 'right',
    render: (item) => <span className="tabular">{formatNumber(item.looted)}</span>,
    sortValue: (item) => item.looted * item.listAt,
  },
  {
    key: 'cheapest',
    header: 'Cheapest now',
    align: 'right',
    render: (item) => <PriceTag copper={item.cheapest} />,
    sortValue: (item) => item.cheapest,
  },
  {
    key: 'listAt',
    header: 'List at',
    title: 'Per unit, before the auction house cut',
    align: 'right',
    render: (item) => (
      <span className="whitespace-nowrap">
        <PriceTag copper={item.listAt} />
        {item.ahead > 0 && (
          <span className="block text-xs text-zinc-500">{formatNumber(item.ahead)} cheaper sell first</span>
        )}
      </span>
    ),
    sortValue: (item) => item.listAt,
  },
  {
    key: 'sells',
    header: 'Sells',
    align: 'right',
    render: (item) => <SellRate soldPerDay={item.soldPerDay} />,
    sortValue: (item) => item.soldPerDay,
  },
  {
    key: 'trend',
    header: 'Week',
    title: WEEK_TREND_HINT,
    align: 'right',
    render: (item) => <WeekTrend trend={item.trend} />,
    sortValue: (item) => item.trend,
  },
  {
    key: 'craft',
    header: 'Or craft',
    title: 'The best craft that uses it, and how much more each one brings in than selling it as it is',
    render: (item) => <BestCraft options={item.crafts} />,
    sortValue: (item) => item.crafts[0]?.gain ?? null,
  },
  {
    key: 'dearHours',
    header: 'Dearest hours',
    title: "When it usually sells highest, against the day's typical price",
    align: 'right',
    render: (item) =>
      item.dearHours === null ? (
        <span className="text-zinc-500">no steady pattern</span>
      ) : (
        <span className="tabular whitespace-nowrap">
          {localHour(item.dearHours.start)}–{localHour(item.dearHours.start + item.dearHours.hours)}
          <span className="block text-xs text-green-400">+{Math.round(item.dearHours.premium * 100)}%</span>
        </span>
      ),
    sortValue: (item) => item.dearHours?.premium ?? null,
  },
]

function BestCraft({ options }: { options: CraftOption[] }) {
  const best = options[0]
  if (!best || best.gain <= 0) return <span className="text-zinc-500">sell as it is</span>
  const others = options
    .slice(1)
    .filter((option) => option.gain > 0)
    .map((option) => `${option.name}: ${formatCopperShort(option.gain)} more each`)
  return (
    <span title={others.length > 0 ? `Also: ${others.join('; ')}` : undefined}>
      {best.name}
      <span className="block text-xs text-zinc-500">
        <span className="text-green-400">
          +<PriceTag copper={best.gain} />
        </span>{' '}
        each · {best.profession} {best.skill}
        {best.uses > 1 && <> · uses {best.uses}</>} · sells <SellRate soldPerDay={best.soldPerDay} />
      </span>
    </span>
  )
}

function Node({ node }: { node: NodeStat }) {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-medium text-zinc-100">
          {node.node}
          <span className="ml-2 font-normal text-zinc-500">
            {formatNumber(node.visits)} {node.visits === 1 ? 'visit' : 'visits'}, {(node.taps / node.visits).toFixed(1)}{' '}
            taps each
          </span>
        </h2>
        <span className="text-sm text-zinc-400">
          Worth <PriceTag copper={node.valuePerVisit} /> a visit
        </span>
      </div>
      <p className="text-xs text-zinc-500">
        {node.zones.map((zone) => `${zone.zone} ${formatNumber(zone.visits)}`).join(' · ')}
      </p>
      <DataTable
        rows={node.items}
        columns={COLUMNS}
        rowKey={(item) => item.itemId}
        initialSort={{ key: 'value', direction: 'desc' }}
      />
    </section>
  )
}

// 0.25 -> "25%", 0.031 -> "3.1%"
function percent(share: number): string {
  const value = share * 100
  return `${value >= 10 || value === 0 ? Math.round(value) : value.toFixed(1)}%`
}

const COLUMNS: Column<NodeItemStat>[] = [
  {
    key: 'item',
    header: 'Item',
    render: (item) => <ItemName id={item.itemId} name={item.name} quality={item.quality} link={item.seen} />,
    sortValue: (item) => item.name,
  },
  {
    key: 'share',
    header: 'Drops in',
    title: 'Share of visits that gave it at least once, with the range the true rate probably lies in',
    align: 'right',
    render: (item) => (
      <span className="tabular whitespace-nowrap">
        {percent(item.share)}
        <span className="block text-xs text-zinc-500 sm:ml-1.5 sm:inline">
          {percent(item.shareLow)}–{percent(item.shareHigh)}
        </span>
      </span>
    ),
    sortValue: (item) => item.share,
  },
  {
    key: 'perVisit',
    header: 'Per visit',
    title: 'Average number per visit',
    align: 'right',
    render: (item) => (
      <span className="tabular">{item.perVisit < 10 ? item.perVisit.toFixed(2) : item.perVisit.toFixed(1)}</span>
    ),
    sortValue: (item) => item.perVisit,
  },
  {
    key: 'price',
    header: 'Cheapest now',
    align: 'right',
    render: (item) =>
      item.unitPrice === null ? (
        <span className="text-zinc-500">not listed</span>
      ) : (
        <PriceTag copper={item.unitPrice} />
      ),
    sortValue: (item) => item.unitPrice,
  },
  {
    key: 'value',
    header: 'Value a visit',
    title: 'Per visit, at the cheapest listing after the auction house cut',
    align: 'right',
    render: (item) =>
      item.valuePerVisit === null ? <span className="text-zinc-500">–</span> : <PriceTag copper={item.valuePerVisit} />,
    sortValue: (item) => item.valuePerVisit,
  },
]
