import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

export const PACKAGE_TYPES = ['DOCUMENT', 'PARCEL', 'FRAGILE', 'PERISHABLE', 'HEAVY']
export const PRICING_TIERS = ['STANDARD', 'EXPRESS', 'SAME_DAY']
export const STATUSES = [
  'REQUESTED',
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'FAILED',
  'CANCELLED',
]

const TRANSITIONS = {
  REQUESTED: ['PICKED_UP', 'CANCELLED', 'FAILED'],
  PICKED_UP: ['IN_TRANSIT', 'CANCELLED', 'FAILED'],
  IN_TRANSIT: ['OUT_FOR_DELIVERY', 'FAILED'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'FAILED'],
  DELIVERED: [],
  FAILED: ['REQUESTED'], // retry
  CANCELLED: [],
}
const TIER = { STANDARD: 1, EXPRESS: 1.5, SAME_DAY: 2 }
const TYPE = { DOCUMENT: 0.8, PARCEL: 1, FRAGILE: 1.3, PERISHABLE: 1.3, HEAVY: 1.5 }

export const canTransition = (from, to) => TRANSITIONS[from]?.includes(to) ?? false

// Server-side price: never trust a client-supplied cost.
export const calculateCost = ({ distanceKm, weightKg, pricingTier, packageType }) =>
  Number(
    (
      (Math.max(distanceKm, 1) * 5 + Math.max(weightKg, 0.5) * 10 + 30) *
      TIER[pricingTier] *
      TYPE[packageType]
    ).toFixed(2),
  )

export const newTrackingNumber = () =>
  `CL-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`.toUpperCase()

export const newHandoverCode = () => String(randomInt(100000, 1000000))
export const hashCode = (code) => createHash('sha256').update(code).digest('hex')
export const codeMatches = (code, hash) => {
  const a = Buffer.from(hashCode(code)),
    b = Buffer.from(hash ?? '')
  return a.length === b.length && timingSafeEqual(a, b)
}

// user = JWT payload { id, role }; s = shipment row.
export const canSee = (user, s) =>
  user.role === 'ADMIN' || s.customerId === user.id || s.courierId === user.id

// Admin: any valid move. Courier: only their own shipment, never cancel/reopen. Customer: cancel own untouched shipment.
export function mayChangeStatus(user, s, to) {
  if (user.role === 'ADMIN') return true
  if (user.role === 'COURIER')
    return s.courierId === user.id && to !== 'CANCELLED' && to !== 'REQUESTED'
  return s.customerId === user.id && s.status === 'REQUESTED' && to === 'CANCELLED'
}
