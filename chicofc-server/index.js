const express = require('express')
const admin = require('firebase-admin')
const cors = require('cors')

const app = express()
app.use(express.json())
app.use(cors())

admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n')
  })
})

const db = admin.firestore()

// Middleware admin
async function requireAdmin(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '')
  if (!token) return res.status(401).json({ error: 'Token ausente' })
  try {
    const decoded = await admin.auth().verifyIdToken(token)
    const playerDoc = await db.collection('players').doc(decoded.uid).get()
    if (!playerDoc.exists || playerDoc.data().role !== 'admin') {
      return res.status(403).json({ error: 'Acesso restrito a admins' })
    }
    req.uid = decoded.uid
    next()
  } catch (e) {
    return res.status(401).json({ error: 'Token inválido' })
  }
}

// Busca tokens FCM de jogadores
async function getTokensForUsers(userIds) {
  const tokens = []
  for (const uid of userIds) {
    const snap = await db.collection('fcm_tokens').doc(uid).get()
    if (snap.exists && snap.data().token) tokens.push(snap.data().token)
  }
  return tokens
}

// Dispara notificação para tokens
async function sendPush(tokens, title, body) {
  if (!tokens.length) return { sent: 0, failed: 0 }
  const result = await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    webpush: {
      notification: { title, body, icon: '/logo.png', badge: '/logo.png' }
    }
  })
  return { sent: result.successCount, failed: result.failureCount }
}

// POST /notify — admin dispara manualmente para quem não confirmou
app.post('/notify', requireAdmin, async (req, res) => {
  try {
    const { gameId, message } = req.body
    if (!gameId) return res.status(400).json({ error: 'gameId obrigatório' })

    const attendancesSnap = await db.collection('attendances')
      .where('game_id', '==', gameId).get()
    const respondedIds = new Set(attendancesSnap.docs.map(d => d.data().user_id))

    const playersSnap = await db.collection('players').where('active', '==', true).get()
    const pendingIds = playersSnap.docs
      .filter(d => !respondedIds.has(d.id))
      .map(d => d.id)

    if (!pendingIds.length) return res.json({ success: true, sent: 0, message: 'Todos já responderam!' })

    const tokens = await getTokensForUsers(pendingIds)
    if (!tokens.length) return res.json({ success: true, sent: 0, message: 'Nenhum token FCM encontrado' })

    const result = await sendPush(
      tokens,
      '⚽ Chico FC',
      message || 'Você ainda não confirmou presença no jogo de quarta!'
    )

    res.json({ success: true, ...result, pending: pendingIds.length })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Erro interno', details: e.message })
  }
})

// Cron interno — chamado pelo próprio servidor via setInterval
async function cronDia4() {
  console.log('[CRON] Dia 4 — notificando mensalistas para pagar')
  try {
    const playersSnap = await db.collection('players')
      .where('active', '==', true)
      .where('player_type', '==', 'mensalista')
      .get()
    const ids = playersSnap.docs.map(d => d.id)
    const tokens = await getTokensForUsers(ids)
    const result = await sendPush(
      tokens,
      '💰 Caixinha — lembrete',
      'Amanhã é dia 5! Não esqueça de pagar a mensalidade.'
    )
    console.log(`[CRON] Dia 4 — enviado para ${result.sent} mensalistas`)
  } catch (e) {
    console.error('[CRON] Erro dia 4:', e.message)
  }
}

async function cronDia5() {
  console.log('[CRON] Dia 5 — descontando despesa da quadra')
  try {
    const configSnap = await db.collection('config').doc('caixinha').get()
    const quadraCost = configSnap.exists ? (configSnap.data().quadraCost ?? 910) : 910

    const now = new Date()
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

    // Verifica se já debitou esse mês
    const existing = await db.collection('payments')
      .where('type', '==', 'despesa')
      .where('month', '==', month)
      .get()

    if (!existing.empty) {
      console.log('[CRON] Dia 5 — despesa já lançada para', month)
      return
    }

    await db.collection('payments').add({
      type: 'despesa',
      amount: quadraCost,
      month,
      paid: true,
      created_at: now.toISOString()
    })

    console.log(`[CRON] Dia 5 — despesa de R$${quadraCost} lançada para ${month}`)
  } catch (e) {
    console.error('[CRON] Erro dia 5:', e.message)
  }
}

// Verifica a cada hora se é dia 4 ou 5
function startCron() {
  setInterval(async () => {
    const now = new Date()
    const day = now.getDate()
    const hour = now.getHours()

    // Dia 4 às 9h — aviso de pagamento
    if (day === 4 && hour === 9) await cronDia4()

    // Dia 5 às 8h — debita despesa
    if (day === 5 && hour === 8) await cronDia5()
  }, 60 * 60 * 1000) // a cada 1 hora
}

startCron()

// Health check
app.get('/', (req, res) => res.json({ status: 'ok', service: 'ChicoFC Notifications' }))

const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`)
  console.log('Cron jobs ativos: dia 4 às 9h (aviso) e dia 5 às 8h (débito)')
})
