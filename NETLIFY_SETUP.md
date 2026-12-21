# Configuration Netlify de Trajet

Le dépôt est préparé pour Netlify avec le runtime Next.js. Le site doit rester en maintenance pendant les vérifications.

## Paramètres de build

- Dépôt : `aa5930/navigateur-intelligent`
- Commande : `npm run build`
- Version Node : `22`
- Fichier de configuration : `netlify.toml`

La production et les Branch Deploys restent en maintenance. Les Deploy Previews sont volontairement accessibles pour permettre les essais sans ouvrir le site public de production.

## Variables Netlify à configurer

Variables nécessaires à la connexion Supabase :

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
- `SITE_MAINTENANCE_MODE=true` pour la production (la configuration du contexte Deploy Preview la remplace par `false`).

Variables nécessaires aux notifications administrateur :

- `ADMIN_NOTIFICATION_EMAIL` : adresse qui reçoit les alertes.
- `RESEND_API_KEY` : clé API Resend, à saisir uniquement dans les variables secrètes Netlify.
- `NOTIFICATION_FROM_EMAIL` : adresse expéditrice vérifiée dans Resend.

Ne jamais placer de clé secrète dans le dépôt GitHub ou dans le code côté navigateur.

## Connexion Google

Dans Supabase, activer le fournisseur Google avec les identifiants OAuth créés dans Google Cloud. Ajouter l'URL publique Netlify aux URL de site et de redirection autorisées dans les paramètres Auth de Supabase. Garder les identifiants privés dans les champs sécurisés du tableau de bord.

## Vérifications avant ouverture

1. Vérifier que le Deploy Preview Netlify compile et que son URL de prévisualisation est accessible.
2. Tester la page de maintenance : elle doit répondre sans exposer l'application.
3. Vérifier la connexion Google après configuration des identifiants.
4. Créer une tournée avec un compte de test et vérifier sa présence dans l'historique.
5. Confirmer une étape à l'arrêt et vérifier que `completed_at` est conservé.
6. Tester la simulation : arrêt, écoulement du temps, redémarrage et remise à zéro.
7. Vérifier la réception des alertes de connexion et de création/fin de tournée.
8. Ne désactiver la maintenance qu'après validation explicite et tests de production.

Vercel reste conservé comme hébergeur de secours. Cette préparation Netlify ne supprime ni les configurations ni les fonctionnalités existantes.
