# ChicoFC Notification Server

Servidor de notificações push para o app ChicoFC.

## Variáveis de ambiente (configurar no Render)

- FIREBASE_PROJECT_ID=chico-fc
- FIREBASE_CLIENT_EMAIL=firebase-adminsdk-fbsvc@chico-fc.iam.gserviceaccount.com
- FIREBASE_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\n...

## Endpoint

POST /notify
- Authorization: Bearer {idToken do admin}
- Body: { gameId: "2025-05-07", message: "Confirme sua presença!" }
