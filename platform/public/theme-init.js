// Synchronous and same-origin so the first paint respects the saved preference
// even when the application bundle is still downloading.
;(() => {
  let choice
  try { choice = localStorage.getItem('glas.theme') } catch {}
  const dark = choice === 'dark' || (choice !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#121419' : '#faf9f7')
})()
