export type TranscriptionHints={context:string,keywords:string[]}

// Hints describe the campaign, never supplied prices, dates or contact numbers.
export function recognizers(hints?:TranscriptionHints) {
  const clean=(s:string)=>s.replace(/[\p{N}\p{C}]+/gu,' ').replace(/\s+/gu,' ').trim()
  const prompt=clean(hints?.context??'').slice(0,600)||'Телефонный разговор на русском языке.'
  const keywords=[...new Set((hints?.keywords??[]).map(clean)
    .filter(s=>s.length<=60&&/\p{L}/u.test(s)))].slice(0,50)
  return [
    {model:'gpt-transcribe',languages:['ru'],prompt,...(keywords.length?{keywords}:{})},
    {model:'gpt-4o-transcribe',language:'ru',prompt},
    {model:'gpt-4o-mini-transcribe',language:'ru'}
  ]
}

// Only retry an incompatible session setting before any audio is sent.
// Errors on authentication, quota, tools or transport are terminal.
export function unsupportedOption(error:{type?:string,code?:string,param?:string,message?:string}) {
  const code=error.code??''
  if(/auth|permission|quota|rate_limit|billing|server_error/i.test(code+' '+error.type))return
  const field=(error.param??'')+' '+(error.message??'')
  if(/reasoning|effort/i.test(field))return 'reasoning'
  if(/transcri(?:ption|be)|keywords|languages/i.test(field))return 'transcription'
  if(!error.param&&/invalid_request_error|invalid_value|unknown_parameter|unsupported_(parameter|value|model)/i.test(code+' '+error.type))
    return 'unspecified'
}
