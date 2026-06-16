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

async function getTokensForUsers(userIds) {
  const tokens = []
  for (const uid of userIds) {
    const snap = await db.collection('fcm_tokens').doc(uid).get()
    if (snap.exists && snap.data().token) tokens.push(snap.data().token)
  }
  return tokens
}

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

// Lança despesa do mês se ainda não foi lançada
async function lancarDespesaMes() {
  const configSnap = await db.collection('config').doc('caixinha').get()
  const quadraCost = configSnap.exists ? (configSnap.data().quadraCost ?? 910) : 910
  const now = new Date()
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  const existing = await db.collection('payments')
    .where('type', '==', 'despesa')
    .where('month', '==', month)
    .get()

  if (!existing.empty) {
    return { already: true, month }
  }

  await db.collection('payments').add({
    type: 'despesa', amount: quadraCost, month, paid: true,
    created_at: now.toISOString()
  })

  return { created: true, month, amount: quadraCost }
}

// POST /notify — notifica todos que NÃO estão confirmados nem na lista de espera
app.post('/notify', requireAdmin, async (req, res) => {
  try {
    const { gameId, message } = req.body
    if (!gameId) return res.status(400).json({ error: 'gameId obrigatório' })

    const attendancesSnap = await db.collection('attendances')
      .where('game_id', '==', gameId)
      .get()

    const confirmedIds = new Set(
      attendancesSnap.docs
        .filter(d => ['confirmed', 'waitlist'].includes(d.data().status))
        .map(d => d.data().user_id)
    )

    const playersSnap = await db.collection('players')
      .where('active', '==', true)
      .get()

    const targetIds = playersSnap.docs
      .filter(d => !confirmedIds.has(d.id))
      .map(d => d.id)

    if (!targetIds.length) {
      return res.json({ success: true, sent: 0, message: 'Todos já confirmados!' })
    }

    const tokens = await getTokensForUsers(targetIds)
    if (!tokens.length) {
      return res.json({ success: true, sent: 0, message: 'Nenhum token FCM encontrado', targets: targetIds.length })
    }

    const result = await sendPush(
      tokens,
      '⚽ Chico FC',
      message || 'Você ainda não confirmou presença no jogo de quarta!'
    )

    res.json({ success: true, sent: result.sent, failed: result.failed, targets: targetIds.length, withToken: tokens.length })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Erro interno', details: e.message })
  }
})

// POST /notify-cobranca — notifica um jogador específico (userId) ou todos os ativos
app.post('/notify-cobranca', requireAdmin, async (req, res) => {
  try {
    const { userId, message } = req.body

    let targetIds = []

    if (userId) {
      targetIds = [userId]
    } else {
      const playersSnap = await db.collection('players')
        .where('active', '==', true)
        .get()
      targetIds = playersSnap.docs.map(d => d.id)
    }

    if (!targetIds.length) {
      return res.json({ success: true, sent: 0, message: 'Nenhum jogador encontrado' })
    }

    const tokens = await getTokensForUsers(targetIds)
    if (!tokens.length) {
      return res.json({ success: true, sent: 0, message: 'Nenhum token FCM encontrado', targets: targetIds.length })
    }

    const result = await sendPush(
      tokens,
      '💰 Chico FC',
      message || 'Você ainda tem pagamento pendente. Por favor, efetue o pagamento!'
    )

    res.json({ success: true, sent: result.sent, failed: result.failed, targets: targetIds.length, withToken: tokens.length })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Erro interno', details: e.message })
  }
})

// GET /check-despesa — verifica e lança despesa do mês se necessário (pode ser chamado manualmente)
app.get('/check-despesa', async (req, res) => {
  try {
    const result = await lancarDespesaMes()
    res.json({ success: true, ...result })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Cron — roda a cada hora e verifica se está no período correto
// Tolerante: verifica dia >= 5 E se despesa ainda não foi lançada no mês
async function cronDia4() {
  try {
    const playersSnap = await db.collection('players')
      .where('active', '==', true)
      .where('player_type', '==', 'mensalista')
      .get()
    const ids = playersSnap.docs.map(d => d.id)
    const tokens = await getTokensForUsers(ids)
    const result = await sendPush(tokens, '💰 Caixinha — lembrete', 'Amanhã é dia 5! Não esqueça de pagar a mensalidade.')
    console.log(`[CRON] Dia 4 — enviado para ${result.sent} mensalistas`)
  } catch (e) {
    console.error('[CRON] Erro dia 4:', e.message)
  }
}

async function cronDia5() {
  try {
    const result = await lancarDespesaMes()
    if (result.already) {
      console.log('[CRON] Dia 5 — despesa já lançada para', result.month)
    } else {
      console.log(`[CRON] Dia 5 — despesa R$${result.amount} lançada para ${result.month}`)
    }
  } catch (e) {
    console.error('[CRON] Erro dia 5:', e.message)
  }
}

function startCron() {
  // Roda a cada hora
  setInterval(async () => {
    const now = new Date()
    const day = now.getDate()
    const hour = now.getHours()

    // Dia 4 às 9h — aviso mensalidade
    if (day === 4 && hour === 9) await cronDia4()

    // Dia 5 a partir das 8h — lança despesa (tolerante a reinicializações)
    if (day >= 5 && day <= 7 && hour >= 8) await cronDia5()
  }, 60 * 60 * 1000)

  // Roda imediatamente ao iniciar para pegar dias perdidos
  setTimeout(async () => {
    const now = new Date()
    const day = now.getDate()
    if (day >= 5 && day <= 7) {
      console.log('[STARTUP] Verificando despesa do mês...')
      await cronDia5()
    }
  }, 5000)
}

startCron()

// Cria jogador no Firebase Auth + Firestore com privilégios admin
app.post('/create-player', requireAdmin, async (req, res) => {
  const { email, password, name, player_type, role } = req.body
  if (!email || !password || !name) return res.status(400).json({ error: 'email, password e name são obrigatórios' })
  try {
    let uid
    try {
      const userRecord = await admin.auth().createUser({ email: email.trim().toLowerCase(), password })
      uid = userRecord.uid
    } catch (authErr) {
      if (authErr.code === 'auth/email-already-exists') {
        const existing = await admin.auth().getUserByEmail(email.trim().toLowerCase())
        uid = existing.uid
      } else {
        throw authErr
      }
    }
    await db.collection('players').doc(uid).set({
      name: name.trim(),
      email: email.trim().toLowerCase(),
      player_type: player_type || 'mensalista',
      role: role || 'player',
      active: true,
      termsAccepted: false,
      created_at: new Date().toISOString()
    })
    res.json({ success: true, uid })
  } catch (e) {
    console.error('[create-player]', e)
    res.status(500).json({ error: e.code || e.message || 'Erro desconhecido' })
  }
})

app.get('/', (req, res) => res.json({ status: 'ok', service: 'ChicoFC Notifications', version: '2.0' }))

const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`)
  console.log('Cron: dia 4 às 9h | dia 5-7 a partir das 8h (tolerante)')
})
