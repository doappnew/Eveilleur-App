# Réveilleur

Collez l'adresse de vos applications : Réveilleur les appelle toutes les 5 à 14 minutes pour qu'elles ne s'endorment plus (Render endort après 15 min d'inactivité).

## Fonctions
- Plusieurs applications à la fois (jusqu'à 200), 5 contrôles en parallèle
- 3 tentatives par contrôle, délai de 90 s (démarrage à froid)
- Historique, disponibilité, temps de réponse, pause/reprise
- Diagnostic en français par l'IA après 3 échecs de suite (facultatif)
- Protégé par mot de passe, anti-SSRF, écriture atomique des données

## Variables d'environnement
| Nom | Rôle |
|---|---|
| `ADMIN_PASSWORD` | Obligatoire, 8 caractères minimum. Identifiant : n'importe lequel. |
| `ANTHROPIC_API_KEY` | Facultatif, active le diagnostic IA |
| `DATA_DIR` | Dossier des données (`/data` sur Render avec disque) |

## Lancer en local
```
ADMIN_PASSWORD=monmotdepasse node server.js
```

## Important
Réveilleur doit lui-même rester éveillé : utilisez l'offre Render payante (Starter), ou en gratuit, faites appeler `/health` de Réveilleur par UptimeRobot (sur l'offre gratuite, les données sont perdues à chaque redémarrage).
