'use client'

// Category table for one White Space dimension, with the zero-sample
// categories collapsed behind a toggle.
//
// A dimension lists every category it defines, including ones with 0
// projects in the sample. When several are empty, the table becomes a run
// of "0 | 0% | — | N" rows that an external review flagged as dead
// vertical space. Present categories render first; absent ones (0 sample
// projects) are grouped under an expandable row, but only when there are
// enough to be worth a toggle — below the threshold the full table is
// clearer than a control.
//
// Absent rows stay mounted and use `print:table-row`, so save-as-PDF
// shows the complete dimension even when collapsed on screen; the toggle
// control is `print:hidden`. No data is dropped — the structured
// agent_outputs and the .md export are unchanged.

import { useState } from 'react'
import { ChevronDown } from 'lucide-react'

interface Category {
  name: string
  projectCount: number
  fundingTotal: number
  broaderNihCount: number
}

const COLLAPSE_THRESHOLD = 3

function formatMoney(n: number): string {
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `$${(n / 1_000).toFixed(0)}K`
  return `$${n}`
}

function CategoryRow({
  cat,
  totalProjects,
  muted,
  className,
}: {
  cat: Category
  totalProjects: number
  muted?: boolean
  className?: string
}) {
  const share = totalProjects > 0 ? ((cat.projectCount / totalProjects) * 100).toFixed(0) : '0'
  return (
    <tr className={`border-b border-gray-100 last:border-b-0 ${className ?? ''}`}>
      <td className={`px-6 py-2 text-[14px] ${muted ? 'text-gray-400' : 'text-gray-900'}`}>
        {cat.name}
      </td>
      <td className={`px-4 py-2 text-[14px] tabular-nums text-right ${muted ? 'text-gray-400' : 'text-gray-700'}`}>
        {cat.projectCount}
        <span className="text-[12px] text-gray-400 ml-1">({share}%)</span>
      </td>
      <td className={`px-4 py-2 text-[14px] tabular-nums text-right ${muted ? 'text-gray-400' : 'text-gray-700'}`}>
        {cat.fundingTotal > 0 ? formatMoney(cat.fundingTotal) : '—'}
      </td>
      <td className="px-6 py-2 text-[14px] text-gray-500 tabular-nums text-right">
        {cat.broaderNihCount.toLocaleString()}
      </td>
    </tr>
  )
}

export function DimensionCategoryTable({
  categories,
  totalProjects,
  totalUnclassified,
  broaderHeader,
}: {
  categories: Category[]
  totalProjects: number
  totalUnclassified: number
  broaderHeader: string
}) {
  const [open, setOpen] = useState(false)
  const present = categories.filter((c) => c.projectCount > 0)
  const absent = categories.filter((c) => c.projectCount === 0)
  const collapse = absent.length >= COLLAPSE_THRESHOLD
  const leadRows = collapse ? present : categories

  return (
    <div className="my-4 -mx-6 overflow-x-auto">
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr className="border-y border-gray-200 bg-gray-50/60">
            <th className="px-6 py-2 text-left text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
              Category
            </th>
            <th className="px-4 py-2 text-right text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
              Sample
            </th>
            <th className="px-4 py-2 text-right text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
              Funding
            </th>
            <th className="px-6 py-2 text-right text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
              {broaderHeader}
            </th>
          </tr>
        </thead>
        <tbody>
          {leadRows.map((cat) => (
            <CategoryRow key={cat.name} cat={cat} totalProjects={totalProjects} />
          ))}
          {collapse && (
            <>
              <tr className="border-b border-gray-100 print:hidden">
                <td colSpan={4} className="px-6 py-2">
                  <button
                    type="button"
                    onClick={() => setOpen((o) => !o)}
                    aria-expanded={open}
                    className="inline-flex items-center gap-1.5 text-[13px] font-medium text-gray-500 hover:text-gray-700 cursor-pointer"
                  >
                    <ChevronDown
                      className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`}
                    />
                    {open ? 'Hide' : 'Show'} {absent.length} categories with no projects in the sample
                  </button>
                </td>
              </tr>
              {absent.map((cat) => (
                <CategoryRow
                  key={cat.name}
                  cat={cat}
                  totalProjects={totalProjects}
                  muted
                  className={`${open ? '' : 'hidden'} print:table-row`}
                />
              ))}
            </>
          )}
          {totalUnclassified > 0 && (
            <tr className="border-b border-gray-100">
              <td className="px-6 py-2 text-[13px] text-gray-400 italic">Not classified</td>
              <td className="px-4 py-2 text-[13px] text-gray-400 tabular-nums text-right">
                {totalUnclassified}
              </td>
              <td className="px-4 py-2" />
              <td className="px-6 py-2" />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
