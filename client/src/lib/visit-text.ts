export function visitText(ru: string, kk: string) {
  return typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('lang') === 'kz' ? kk : ru;
}
