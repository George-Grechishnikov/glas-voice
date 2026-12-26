// Scope list views to a campaign. The extra segment disambiguates a board
// from a link to a specific contact. No names or search terms enter the URL.
export function workspaceHash(page: string, section: string | undefined, campaign: string) {
  const detail = section || (page === 'results' ? 'board' : page === 'history' ? 'list' : '')
  const scoped = page === 'results' || page === 'history' ||
    (page === 'phone' && detail === 'contacts') || (page === 'campaigns' && detail && detail !== 'all')
  return '#' + page + (detail ? '/' + detail : '') + (scoped ? '/c/' + campaign : '')
}

export function campaignFromHash(hash: string) {
  const scoped = /^#(?:results\/(?:board|table|review|refusals|tasks)|history\/(?:list|answered)|phone\/contacts|campaigns\/(?:overview|script|fields|rules|knowledge|tools))\/c\/([a-z0-9-]+)$/i
  const oldResult = /^#results\/(?:board|table|review|refusals)\/([a-z0-9-]+)$/i
  return (scoped.exec(hash) ?? oldResult.exec(hash))?.[1]
}
