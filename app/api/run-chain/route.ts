import { createClient } from '@supabase/supabase-js'

// Each step calls Gemini once; give a multi-step chain enough time to finish
export const maxDuration = 60

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent'

type StepRow = {
  id: string
  step_order: number
  description: string | null
  prompt_template: string
}

// Fill a step's template. {input} = the tester's original input,
// {previous} = the output of the step before (or the input for step 1).
// A template without placeholders gets the previous output appended.
function buildPrompt(template: string, input: string, previous: string) {
  const usesPlaceholder = /\{\{?\s*(input|previous)\s*\}?\}/i.test(template)
  const filled = template
    .replace(/\{\{?\s*input\s*\}?\}/gi, input)
    .replace(/\{\{?\s*previous\s*\}?\}/gi, previous)
  return usesPlaceholder ? filled : `${filled}\n\nInput:\n${previous}`
}

async function callGemini(apiKey: string, prompt: string) {
  const res = await fetch(GEMINI_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      systemInstruction: {
        parts: [{ text: 'You are one step in a prompt chain for LionRoaRoast, a Columbia University and NYC roast app. Follow the instruction exactly and reply concisely with plain text only.' }],
      },
    }),
  })
  const result = await res.json()
  if (!res.ok || result.error) {
    throw new Error(result?.error?.message || `Gemini request failed (${res.status})`)
  }
  const text = result?.candidates?.[0]?.content?.parts?.[0]?.text
  if (!text) throw new Error('Gemini returned no text')
  return String(text).trim()
}

export async function POST(request: Request) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!token) return Response.json({ error: 'Please sign in first.' }, { status: 401 })

  // Act as the signed-in user, so database permissions still apply
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '',
    { global: { headers: { Authorization: `Bearer ${token}` } } }
  )

  const { data: { user } } = await supabase.auth.getUser(token)
  if (!user) return Response.json({ error: 'Session expired. Sign in again.' }, { status: 401 })

  // Staff-only: the same superadmin check as the page itself
  const { data: profile } = await supabase
    .from('profiles')
    .select('is_superadmin')
    .eq('id', user.id)
    .single()
  if (profile?.is_superadmin !== true) {
    return Response.json({ error: 'Superadmin access required.' }, { status: 403 })
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return Response.json({ error: 'Missing GEMINI_API_KEY on the server.' }, { status: 500 })

  const body = await request.json().catch(() => ({}))
  const chainId = body?.chainId
  const input = String(body?.input || '').trim()
  if (!chainId || !input) {
    return Response.json({ error: 'Pick a chain and enter a test input.' }, { status: 400 })
  }

  const { data: chain } = await supabase
    .from('prompt_chains')
    .select('id, name')
    .eq('id', chainId)
    .single()
  if (!chain) return Response.json({ error: 'Prompt chain not found.' }, { status: 404 })

  const { data: steps } = await supabase
    .from('prompt_chain_steps')
    .select('id, step_order, description, prompt_template')
    .eq('chain_id', chainId)
    .order('step_order', { ascending: true })
  if (!steps || steps.length === 0) {
    return Response.json({ error: 'Add at least one step before running the chain.' }, { status: 400 })
  }

  // Run the steps in order; each step receives the previous step's output
  const results: { step_order: number; description: string; output: string }[] = []
  let previous = input
  try {
    for (const step of steps as StepRow[]) {
      const prompt = buildPrompt(step.prompt_template, input, previous)
      const output = await callGemini(apiKey, prompt)
      results.push({
        step_order: step.step_order,
        description: step.description || `Step ${step.step_order}`,
        output,
      })
      previous = output
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Chain run failed'
    return Response.json({ error: `Step ${results.length + 1} failed: ${message}` }, { status: 502 })
  }

  // Save the run so it appears in this chain's generated media history
  let outputMedia = `[Run of "${chain.name}"]\nInput: ${input}\n\n`
  results.forEach((r, i) => {
    outputMedia += `Step ${i + 1} · ${r.description}\n${r.output}\n\n`
  })
  outputMedia += `FINAL OUTPUT\n${previous}`

  const { data: saved, error: saveError } = await supabase
    .from('chain_generations')
    .insert([{ chain_id: chainId, input_data: input, output_media: outputMedia }])
    .select()
    .single()
  if (saveError) {
    return Response.json({ error: `Generated, but saving failed: ${saveError.message}` }, { status: 500 })
  }

  return Response.json({ generation: saved, steps: results, final: previous })
}
