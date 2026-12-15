# Réveilleur

Collez l'adresse de vos applications : Réveilleur les appelle toutes les 5 à 14 minutes pour qu'elles ne s'endorment plus (Render endort après 15 min d'inactivité).

## Fonctions
- Plusieurs applications à la fois (jusqu'à 200), 5 contrôles en parallèle
- 3 tentatives par contrôle, délai de 90 s (démarrage à froid)
- Historique, disponibilité, temps de réponse, pause/reprise
- Notifications push sur le téléphone : panne, retour à la normale, rappel toutes les 3 h
- Bouton Modifier (nom, adresse, fréquence) sur chaque application
- Application installable (PWA)
- Diagnostic en français par l'IA après 3 échecs de suite (facultatif)
- Protégé par mot de passe, anti-SSRF, écriture atomique des données

## Variables d'environnement
| Nom | Rôle |
|---|---|
| `ADMIN_EMAIL` | Obligatoire. E-mail du compte administrateur. |
| `ADMIN_PASSWORD` | Obligatoire, 8 caractères minimum. Mot de passe de l'administrateur (changer cette valeur le réinitialise). |
| `SESSION_SECRET` | Conseillé. Chaîne aléatoire longue qui signe les connexions. |
| `CONTACT_EMAIL` | Adresse de contact affichée dans les pages légales. |
| `DEFAULT_MAX_APPS` | Applications par compte gratuit (défaut 5). |
| `MAX_USERS` / `MAX_TOTAL_APPS` | Capacité globale (défaut 2000 comptes / 600 applications). |
| `SIGNUPS_OPEN` | `0` ferme les inscriptions. |
| `GEMINI_API_KEY` | Facultatif, active le diagnostic IA (Gemini). `GEMINI_MODEL` change le modèle (défaut gemini-2.5-flash). `ANTHROPIC_API_KEY` sert de solution de secours. |
| `APPS` | Facultatif : adresses séparées par des virgules, rechargées à chaque démarrage |
| `STORE_URL`, `STORE_SECRET` | Stockage durable dans Supabase (fonction Edge `store`) : applications, historique, appareils |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Clés des notifications push (cloche) |
| `DATA_DIR` | Dossier des données (défaut : `./data`) |

## Lancer en local
```
ADMIN_PASSWORD=monmotdepasse node server.js
```

## Important (Render gratuit)
- Un service gratuit s'endort après 15 min sans visite, y compris Réveilleur. Faites appeler `https://VOTRE-SERVICE.onrender.com/health` toutes les 5 min par UptimeRobot (gratuit) ou cron-job.org.
- Sans disque, les données ajoutées depuis le tableau de bord sont perdues à chaque redémarrage : gardez la liste dans la variable `APPS`.
