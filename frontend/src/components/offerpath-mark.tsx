/** Shared OfferPath identity; surrounding labels provide the accessible name. */
export function OfferPathMark({size = 24}: {size?: number}) {
  return <span className="offerpath-mark" style={{ width: size, height: size }} aria-hidden="true" />
}
