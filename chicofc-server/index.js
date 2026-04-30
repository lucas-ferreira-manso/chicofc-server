const express = require('express')
const admin = require('firebase-admin')
const cors = require('cors')

const app = express()
app.use(express.json())
app.use(cors())

// Inicializa Firebase Admin com variáveis de ambiente
admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n')
  })
})

const db = admin.firestore()

// Middleware de autenticação — verifica se é admin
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

// POST /notify — dispara notificação para quem não respondeu
app.post('/notify', requireAdmin, async (req, res) => {
  try {
    const { gameId, message } = req.body

    if (!gameId) return res.status(400).json({ error: 'gameId obrigatório' })

    // Busca quem já respondeu (confirmed, waitlist ou declined)
    const attendancesSnap = await db.collection('attendances')
      .where('game_id', '==', gameId)
      .get()

    const respondedIds = new Set(attendancesSnap.docs.map(d => d.data().user_id))

    // Busca todos os jogadores ativos
    const playersSnap = await db.collection('players')
      .where('active', '==', true)
      .get()

    // Filtra quem ainda não respondeu
    const pendingPlayers = playersSnap.docs.filter(d => !respondedIds.has(d.id))

    if (pendingPlayers.length === 0) {
      return res.json({ success: true, sent: 0, message: 'Todos já responderam!' })
    }

    // Busca tokens FCM dos jogadores pendentes
    const tokens = []
    for (const player of pendingPlayers) {
      const tokenDoc = await db.collection('fcm_tokens').doc(player.id).get()
      if (tokenDoc.exists && tokenDoc.data().token) {
        tokens.push(tokenDoc.data().token)
      }
    }

    if (tokens.length === 0) {
      return res.json({ success: true, sent: 0, message: 'Nenhum token FCM encontrado' })
    }

    // Dispara notificação
    const notification = {
      title: '⚽ Chico FC',
      body: message || 'Você ainda não confirmou presença no jogo de quarta!'
    }

    const result = await admin.messaging().sendEachForMulticast({
      tokens,
      notification,
      webpush: {
        notification: {
          ...notification,
          icon: '/logo.png',
          badge: '/logo.png'
        }
      }
    })

    res.json({
      success: true,
      sent: result.successCount,
      failed: result.failureCount,
      pending: pendingPlayers.length
    })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Erro interno', details: e.message })
  }
})

// Health check
app.get('/', (req, res) => res.json({ status: 'ok', service: 'ChicoFC Notifications' }))

const PORT = process.env.PORT || 3000
app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
