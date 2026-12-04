import { createClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

const CARRIERS = [
  'Ethos', 'Americo', 'Mutual of Omaha', 'MOO', 'MoO',
  'AIG', 'Core Bridge', 'Corebridge', 'Corebridge Financial',
  'Aflac', 'Transamerica', 'UHL', 'AHL',
  'National Life Group', 'NLG', 'National Life',
  'Instabrain', 'Foresters', 'American National', 'ANICO',
  'Inst Brain', 'Insta Brain', 'InstaBrain'
]
const GUILD_ID = '1497790255238086787'

function normalizeCarrier(carrier: string): string {
  if (carrier === 'MOO' || carrier === 'MoO') return 'Mutual of Omaha'
  if (['Core Bridge', 'Corebridge', 'Corebridge Financial', 'Core'].includes(carrier)) return 'Corebridge'
  if (carrier === 'NLG' || carrier === 'National Life') return 'National Life Group'
  if (carrier === 'ANICO') return 'American National'
  if (carrier.toLowerCase().replace(/\s+/g, '') === 'instabrain') return 'Instabrain'
  return carrier
}

const EXCLUDED_MESSAGE_IDS = new Set([
  '1535416317077749790', // Finley Jarvis $7,200 Ethos - deal did not go through
])

const MANUAL_NAME_OVERRIDES: Record<string, string> = {
  'brandon_goff': 'Brandon Goff',
  'jslzr.': 'Jesus Salazar',
  'vomalities': 'Ryan Keeling',
  'maryemmaclark': 'MaryEmma Mcrae',
  'alexlines.xfg': 'Alex Lines',
  'caden_heck10': 'Caden Heck',
  'rfanning.': 'Richard Fanning',
  'karleysells': 'Karley Lipke',
  'tristanperez1': 'Tristan Perez',
  'the_takiyah': 'Takiyah Campbell',
  'lathanb': 'Lathan Bourgeois',
  '22jchap': 'Justice Chapman',
  'andrew_higdon': 'Andy Higdon',
  'david_73668': 'David Snyder',
  'pdstuffy': 'Ben Smedshammer',
}

async function getDiscordDisplayNames(botToken: string, guildId: string): Promise<Record<string, string>> {
  const nameMap: Record<string, string> = {}
  try {
    const res = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members?limit=1000`, {
      headers: { Authorization: `Bot ${botToken}` }
    })
    const members = await res.json()
    if (Array.isArray(members)) {
      for (const m of members) {
        const username = m.user?.username
        const displayName = MANUAL_NAME_OVERRIDES[username] || m.nick || m.user?.global_name || username
        if (username) nameMap[username] = displayName
      }
    }
  } catch (e) {
    // fail silently, fall back to usernames
  }
  return nameMap
}

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
    const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN!
    const CHANNEL_ID = process.env.DISCORD_SALES_CHANNEL_ID!

    const now = new Date()
    const lookback = new Date(now)
    lookback.setDate(lookback.getDate() - 10) // small overlap buffer, ON CONFLICT handles dupes

    let allMessages: any[] = []
    let before: string | null = null

    for (let i = 0; i < 10; i++) {
      let url = `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages?limit=100`
      if (before) url += `&before=${before}`

      const res = await fetch(url, {
        headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` }
      })
      const batch = await res.json()

      if (!Array.isArray(batch) || batch.length === 0) break

      allMessages = allMessages.concat(batch)
      before = batch[batch.length - 1].id
      const lastTs = new Date(batch[batch.length - 1].timestamp)
      if (lastTs < lookback) break
    }

    const recentMessages = allMessages.filter(m => new Date(m.timestamp) >= lookback)
    const displayNames = await getDiscordDisplayNames(DISCORD_BOT_TOKEN, GUILD_ID)

    const records: any[] = []
    for (const msg of recentMessages) {
      const content = msg.content as string
      const rawUsername = msg.author.username as string

      if (rawUsername.toLowerCase() === 'mikeibraimi') continue
      if (EXCLUDED_MESSAGE_IDS.has(msg.id)) continue

      // Skip replies (celebratory/hype responses), only process original top-level posts
      if (msg.message_reference) continue

      let foundCarrier: string | null = null
      for (const c of CARRIERS) {
        if (content.toLowerCase().includes(c.toLowerCase())) {
          foundCarrier = normalizeCarrier(c)
          break
        }
      }
      if (!foundCarrier) continue

      const contentWithoutMentions = content.replace(/<@[!&]?\d+>/g, '')

      // First priority: find a $-prefixed number
      let numMatch = contentWithoutMentions.match(/\$([\d,]+(?:\.\d+)?)/)

      // Second priority: find any number >= 100 (avoids grabbing policy counts like "2" or "3")
      if (!numMatch) {
        const allNums = [...contentWithoutMentions.matchAll(/\b([\d,]+(?:\.\d+)?)\b/g)]
        const validAmounts = allNums
          .map(m => ({ str: m[1], val: parseFloat(m[1].replace(/,/g, '')) }))
          .filter(n => n.val >= 100)
        if (validAmounts.length > 0) {
          const best = validAmounts.reduce((a, b) => b.val > a.val ? b : a)
          numMatch = [null, best.str] as any
        }
      }

      if (!numMatch) continue
      const amount = parseFloat(numMatch[1].replace(/,/g, ''))
      if (isNaN(amount) || amount <= 0) continue

      const displayName = displayNames[rawUsername] || rawUsername
      const saleDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Chicago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date(msg.timestamp))

      records.push({
        discord_message_id: msg.id,
        sale_date: saleDate,
        agent_name: displayName,
        carrier: foundCarrier,
        amount: amount
      })
    }

    let inserted = 0
    if (records.length > 0) {
      const { error, count } = await supabase
        .from('discord_sales_records')
        .upsert(records, { onConflict: 'discord_message_id', ignoreDuplicates: true, count: 'exact' })

      if (error) {
        return NextResponse.json({ success: false, error: error.message }, { status: 500 })
      }
      inserted = count || 0
    }

    return NextResponse.json({ success: true, messagesScanned: recentMessages.length, recordsProcessed: records.length })
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}
