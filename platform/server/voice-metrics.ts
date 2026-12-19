export { distribution, samples, summarizeVoice } from '../voice-statistics.ts'

// Compare only the latest campaign, version and voice on this route.
// Return no names, contact identifiers, text, recordings or tool output.
export const voiceSampleQuery = `
 WITH latest AS (
   SELECT doc->>'campaignId' AS campaign, doc->>'version' AS version, doc->>'profile' AS profile
   FROM calls WHERE doc->>'gigaSpeechkit'='true' AND doc->>'status'='answered' AND doc->>'ended' IS NOT NULL
   ORDER BY doc->>'started' DESC, id LIMIT 1
 ), ranked AS (
   SELECT doc->'metrics' AS m, doc->'transcriptState'->>'complete'='true' AS complete,
     doc->'metrics'->>'speechkitStrategy' AS strategy,
     row_number() OVER (PARTITION BY doc->'metrics'->>'speechkitStrategy' ORDER BY doc->>'started' DESC, id) AS rn
   FROM calls,latest
   WHERE doc->>'gigaSpeechkit'='true' AND doc->>'status'='answered' AND doc->>'ended' IS NOT NULL
     AND doc->>'campaignId'=campaign AND doc->>'version'=version AND doc->>'profile'=profile
 )
 SELECT strategy,complete,m->'ordinaryVoiceMs' AS ordinary,m->'bargeClearMs' AS interruptions,
        m->'speechkitHandoffMs' AS handoffs,m->>'speechkitIssue' AS issue
 FROM ranked WHERE rn<=3`
