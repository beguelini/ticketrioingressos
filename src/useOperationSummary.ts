import { useEffect, useState } from 'react'
import { api } from './store'

type OperationSummary = {
  orders: number
  approved_orders: number
  approved_cents: number
  sellable_units: number
  pending_deliveries: number
}

export function useOperationSummary(revision=0) {
  const [summary, setSummary] = useState<OperationSummary | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void api.rpc('operation_summary', {}).then(result => {
      if (!active) return
      if (result.error) setError(result.error.message)
      else { setError(''); setSummary(result.data as OperationSummary) }
    })
    return () => { active = false }
  }, [revision])
  return {summary, error}
}
