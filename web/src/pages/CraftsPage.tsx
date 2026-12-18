import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { craftsApi, type Craft } from '../api.ts'
import { DataTable, type Column } from '../components/DataTable.tsx'
import { PriceTag } from '../components/PriceTag.tsx'
import { Picker } from '../components/Picker.tsx'
import { SellRate } from '../components/SellRate.tsx'
import { WEEK_TREND_HINT, WeekTrend } from '../components/WeekTrend.tsx'
import { SELL_RATE_HINT } from '../sellRate.ts'
import { EmptyState, ErrorState, LoadingState } from '../components/States.tsx'
import { formatNumber } from '../format.ts'
import { useSkills } from '../profile.ts'
import { toWholeNumber, useUrlParam } from '../useUrlParam.ts'

// Recipes whose product sells for more than its materials cost. Worked out on
// the server (server/src/crafts.ts).

export function CraftsPage() {
  const [profession, setProfession] = useUrlParam('profession')
  const [show, setShow] = useUrlParam('show')
  const crafts = useQuery({
    queryKey: ['crafts'],
    queryFn: () => craftsApi.list({}),
    refetchInterval: 5 * 60_000,
  })

  // Per craft, in silver; empty = no minimum.
  const [minProfitText, setMinProfitText] = useUrlParam('profit')
  const minProfit = (toWholeNumber(minProfitText) ?? 0) * 100

  // Every profession's crafts unless asked; the box only shows once professions are saved.
  const skills = useSkills()
  const [mine, setMine] = useUrlParam('mine')
  const hasCrafting = (crafts.data?.professions ?? []).some((p) => skills.has(p.id))
  const onlyMine = hasCrafting && mine === '1'
  const canMake = (craft: Craft) => (skills.get(craft.profession.id) ?? 0) >= craft.skill

  const [cooldowns, setCooldowns] = useUrlParam('cooldowns')
  const hideCooldowns = cooldowns === 'hide'

  // Stackable products (the default) or gear.
  const [kindText, setKind] = useUrlParam('kind')
  const kind = kindText === 'gear' ? 'gear' : 'stack'

  const options = [{ id: '', name: 'All' }, ...(crafts.data?.professions ?? [])]
  const rows = (crafts.data?.crafts ?? []).filter(
    (craft) =>
      (profession === '' || craft.profession.id === profession) &&
      craft.kind === kind &&
      (minProfit > 0 ? craft.profit >= minProfit : show === 'all' || craft.profit > 0) &&
      (!onlyMine || canMake(craft)) &&
      !(hideCooldowns && craft.heldBy === 'cooldown'),
  )

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">Crafts</h1>
          <p className="text-sm text-zinc-500">
            What a craft sells for against what its materials cost, at the cheapest prices listed right now.
          </p>
        </div>

        <Picker options={options} value={profession} onChange={setProfession} />
      </div>

      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <Picker options={KINDS} value={kind} onChange={(id) => setKind(id === 'stack' ? '' : id)} />
        <label className="block text-xs text-zinc-400">
          Profit of at least (silver)
          <input
            type="text"
            inputMode="numeric"
            value={minProfitText}
            placeholder="any"
            onChange={(event) => setMinProfitText(event.target.value.replace(/\D/g, '').slice(0, 6))}
            className="tabular mt-1 block w-24 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100 focus:border-amber-500 focus:outline-none"
          />
        </label>
        <label className="flex items-center gap-2 pb-1.5 text-sm text-zinc-300">
          <input
            type="checkbox"
            checked={show === 'all'}
            onChange={(event) => setShow(event.target.checked ? 'all' : '')}
            className="accent-amber-500"
          />
          Show crafts that lose money too
        </label>
        <label className="flex items-center gap-2 pb-1.5 text-sm text-zinc-300">
          <input
            type="checkbox"
            checked={hideCooldowns}
            onChange={(event) => setCooldowns(event.target.checked ? 'hide' : '')}
            className="accent-amber-500"
          />
          Hide cooldown crafts
        </label>
        {hasCrafting && (
          <label className="flex items-center gap-2 pb-1.5 text-sm text-zinc-300">
            <input
              type="checkbox"
              checked={onlyMine}
              onChange={(event) => setMine(event.target.checked ? '1' : '')}
              className="accent-amber-500"
            />
            Only what my character can make
          </label>
        )}
      </div>

      {crafts.isPending ? (
        <LoadingState />
      ) : crafts.isError ? (
        <ErrorState error={crafts.error} />
      ) : rows.length === 0 ? (
        <EmptyState title="Nothing profitable right now">
          <p>No tracked recipe clears its materials by that much at current prices.</p>
        </EmptyState>
      ) : (
        <>
          <DataTable
            rows={rows}
            columns={COLUMNS}
            rowKey={(craft) => `${craft.profession.id}-${craft.spellId}`}
            initialSort={{ key: 'margin', direction: 'desc' }}
          />
          <p className="text-xs text-zinc-500">
            Cost, Sells for and Profit are for one craft, after the auction house keeps{' '}
            {Math.round(crafts.data.ahCut * 100)}% of the sale. Each extra craft buys dearer materials, and the sale
            price will not hold if you flood the market. Materials marked &ldquo;made&rdquo; are cheaper to craft from
            their own inputs than to buy. Where a vendor pays more than the auction house, the sale is to a vendor
            (&ldquo;to a vendor&rdquo;), which takes any number. Gear sells one at a time, so it is priced for a single craft at its cheapest
            listing, or at what a vendor pays if that is more. With fewer than three listed, the listings are ignored
            and gear is priced at the vendor.
            Recipe says where the recipe comes from: a trainer, a vendor, or another player (with its cheapest
            listing now, and how many crafts it takes to pay for itself). Recipes sold by other players are only
            listed once seen on the auction house. Vendor and bought recipes are not checked for reputation, and
            specialisation recipes are left out. Refined Deeprock Salt needs a Salt Shaker, which engineers make. Plans that bind on pickup
            say where they drop.
            Transmutes, Mooncloth, Cured Rugged Hide and Refined Deeprock Salt have a cooldown, so they count as one
            craft.
            &ldquo;Sells&rdquo; is a rough estimate from cheap listings disappearing between hourly snapshots: fast is
            100 or more a day, steady 10 or more, slow fewer.
          </p>
        </>
      )}
    </div>
  )
}

const KINDS = [
  { id: 'stack', name: 'Stackable' },
  { id: 'gear', name: 'Gear' },
]

// Gear has no price history on the site, so it links to Wowhead instead.
function ProductLink({ craft, className, children }: { craft: Craft; className: string; children: ReactNode }) {
  if (craft.kind === 'stack') {
    return (
      <Link to={`/item/${craft.productId}`} className={className}>
        {children}
      </Link>
    )
  }
  return (
    <a
      href={`https://www.wowhead.com/forever/item=${craft.productId}`}
      target="_blank"
      rel="noreferrer"
      className={className}
    >
      {children}
    </a>
  )
}

const COLUMNS: Column<Craft>[] = [
  {
    key: 'craft',
    header: 'Craft',
    render: (craft) => (
      <span className="whitespace-nowrap">
        <ProductLink craft={craft} className="text-zinc-100 hover:underline">
          {craft.name}
        </ProductLink>
        {craft.kind === 'gear' && (
          <span className="ml-1.5 rounded border border-zinc-700 px-1 text-[11px] text-zinc-400">gear</span>
        )}
        {craft.makes > 1 && <span className="tabular text-zinc-500"> ×{formatNumber(craft.makes)}</span>}
        {craft.heldBy === 'cooldown' && (
          <span className="ml-1.5 rounded border border-zinc-700 px-1 text-[11px] text-zinc-400">cooldown</span>
        )}
        <div className="text-xs text-zinc-500">
          {craft.profession.name} {craft.skill}
        </div>
      </span>
    ),
    sortValue: (craft) => craft.name,
  },
  {
    key: 'materials',
    header: 'Materials',
    render: (craft) => (
      <span className="text-zinc-300">
        {craft.materials.map((material, index) => (
          <span key={material.itemId}>
            {index > 0 && ', '}
            <span className="tabular">{formatNumber(material.quantity)}</span>{' '}
            {material.source === 'vendor' ? (
              <span className="text-zinc-400">{material.name}</span>
            ) : (
              <Link to={`/item/${material.itemId}`} className="text-zinc-100 hover:underline">
                {material.name}
              </Link>
            )}
            {material.source === 'crafted' && <span className="text-zinc-500"> (made)</span>}
          </span>
        ))}
      </span>
    ),
  },
  {
    key: 'cost',
    header: 'Cost',
    align: 'right',
    render: (craft) => <PriceTag copper={craft.cost} />,
    sortValue: (craft) => craft.cost,
  },
  {
    key: 'sale',
    header: 'Sells for',
    align: 'right',
    render: (craft) => (
      <span className="whitespace-nowrap">
        <ProductLink craft={craft} className="hover:underline">
          <PriceTag copper={craft.sale} />
        </ProductLink>
        {craft.saleTo === 'vendor' && (
          <span className="block text-xs text-zinc-500">
            to a vendor{craft.kind === 'gear' && craft.listed > 0 && craft.listed < 3 && ` (${craft.listed} listed)`}
          </span>
        )}
      </span>
    ),
    sortValue: (craft) => craft.sale,
  },
  {
    key: 'profit',
    header: 'Profit',
    align: 'right',
    render: (craft) =>
      craft.profit >= 0 ? (
        <PriceTag copper={craft.profit} />
      ) : (
        <span className="text-red-400">
          −<PriceTag copper={-craft.profit} />
        </span>
      ),
    sortValue: (craft) => craft.profit,
  },
  {
    key: 'margin',
    header: 'Margin',
    align: 'right',
    render: (craft) => (craft.cost > 0 ? `${Math.round((craft.profit / craft.cost) * 100)}%` : '–'),
    sortValue: (craft) => (craft.cost > 0 ? craft.profit / craft.cost : 0),
  },
  {
    key: 'soldPerDay',
    header: 'Sells',
    title: SELL_RATE_HINT,
    align: 'right',
    render: (craft) => <SellRate soldPerDay={craft.soldPerDay} />,
    sortValue: (craft) => craft.soldPerDay ?? -1,
  },
  {
    key: 'trend',
    header: 'Week',
    title: WEEK_TREND_HINT,
    align: 'right',
    render: (craft) => <WeekTrend trend={craft.trend} />,
    sortValue: (craft) => craft.trend,
  },
  {
    key: 'listed',
    header: 'On sale',
    align: 'right',
    render: (craft) => formatNumber(craft.listed),
    sortValue: (craft) => craft.listed,
  },
  {
    key: 'recipe',
    header: 'Recipe',
    align: 'right',
    render: (craft) => <RecipeCell craft={craft} />,
    // Trainer and vendor first, then bought recipes by price.
    sortValue: (craft) => (craft.recipe.source === 'bought' ? (craft.recipe.price ?? Number.MAX_SAFE_INTEGER) : 0),
  },
]

// Where the recipe comes from; a bought one shows its cheapest listing and
// how many crafts it takes to pay for itself.
function RecipeCell({ craft }: { craft: Craft }) {
  const { source, itemId, price, listed } = craft.recipe
  if (source === 'device')
    return (
      <a
        href={`https://www.wowhead.com/forever/item=${itemId}`}
        target="_blank"
        rel="noreferrer"
        className="whitespace-nowrap text-zinc-400 hover:underline"
      >
        Needs a {craft.recipe.device}
      </a>
    )
  if (source === 'drop')
    return (
      <span className="whitespace-nowrap text-zinc-400">
        Drop, binds on pickup
        <span className="block text-xs text-zinc-500">{craft.recipe.dropsIn}</span>
      </span>
    )
  if (source !== 'bought') return <span className="text-zinc-400">{source === 'trainer' ? 'Trainer' : 'Vendor'}</span>
  const payback = price !== null && craft.profit > 0 ? Math.ceil(price / craft.profit) : null
  return (
    <span className="whitespace-nowrap">
      {price === null ? (
        <span className="text-zinc-500">none listed</span>
      ) : itemId !== null ? (
        <a
          href={`https://www.wowhead.com/forever/item=${itemId}`}
          target="_blank"
          rel="noreferrer"
          className="hover:underline"
        >
          <PriceTag copper={price} />
        </a>
      ) : (
        <PriceTag copper={price} />
      )}
      <span className="block text-xs text-zinc-500">
        {price !== null && `${formatNumber(listed)} listed`}
        {payback !== null && ` · pays back in ${formatNumber(payback)}`}
      </span>
    </span>
  )
}
