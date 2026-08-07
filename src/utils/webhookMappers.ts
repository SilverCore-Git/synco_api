import type {
  WebhookPayload,
  Embed,
  EmbedField,
  EmbedAuthor,
  EmbedFooter
} from '@/types/webhooks.js';

// ============================================
// Détection des formats de payload
// ============================================

/**
 * Vérifie si un payload semble être au format Discord
 */
export function isDiscordPayload(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  
  // Discord a souvent des embeds qui sont des objets avec des champs spécifiques
  if (Array.isArray(payload.embeds)) {
    return true;
  }
  
  // Discord peut avoir un champ "content" et "username"
  if (typeof payload.content === 'string' && typeof payload.username === 'string') {
    return true;
  }
  
  // Discord a souvent tts, file, etc.
  if (typeof payload.tts === 'boolean' || payload.file || payload.attachments) {
    return true;
  }
  
  return false;
}

/**
 * Vérifie si un payload semble être au format GitHub
 */
export function isGitHubPayload(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  
  // GitHub a toujours un champ "action"
  if (typeof payload.action === 'string') {
    return true;
  }
  
  // GitHub a souvent repository, sender, etc.
  if (payload.repository || payload.sender || payload.issue || payload.pull_request) {
    return true;
  }
  
  return false;
}

/**
 * Vérifie si un payload est déjà au format Synco
 */
export function isSyncoPayload(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  
  return payload._synco !== undefined;
}

// ============================================
// Mapping Discord → Synco
// ============================================

/**
 * Map un embed Discord vers un embed Synco
 */
function mapDiscordEmbed(discordEmbed: any): Embed {
  const embed: Embed = {};
  
  // Champs directs
  if (discordEmbed.title) embed.title = String(discordEmbed.title).substring(0, 256);
  if (discordEmbed.description) embed.description = String(discordEmbed.description).substring(0, 4096);
  if (discordEmbed.url) embed.url = String(discordEmbed.url);
  if (discordEmbed.color) embed.color = formatColor(discordEmbed.color);
  if (discordEmbed.timestamp) embed.timestamp = String(discordEmbed.timestamp);
  
  // Author
  if (discordEmbed.author) {
    embed.author = {} as EmbedAuthor;
    if (discordEmbed.author.name) embed.author.name = String(discordEmbed.author.name).substring(0, 256);
    if (discordEmbed.author.icon_url) embed.author.icon_url = String(discordEmbed.author.icon_url);
  }
  
  // Footer
  if (discordEmbed.footer) {
    embed.footer = {} as EmbedFooter;
    if (discordEmbed.footer.text) embed.footer.text = String(discordEmbed.footer.text).substring(0, 2048);
    if (discordEmbed.footer.icon_url) embed.footer.icon_url = String(discordEmbed.footer.icon_url);
  }
  
  // Fields
  if (discordEmbed.fields && Array.isArray(discordEmbed.fields)) {
    embed.fields = discordEmbed.fields.slice(0, 25).map((field: any) => {
      return {
        name: String(field.name || '').substring(0, 256),
        value: String(field.value || '').substring(0, 1024),
        inline: field.inline === true
      } as EmbedField;
    });
  }
  
  // Image
  if (discordEmbed.image && discordEmbed.image.url) {
    embed.image = { url: String(discordEmbed.image.url) };
  }
  
  // Thumbnail
  if (discordEmbed.thumbnail && discordEmbed.thumbnail.url) {
    embed.thumbnail = { url: String(discordEmbed.thumbnail.url) };
  }
  
  return embed;
}

/**
 * Map un payload Discord vers le format Synco
 */
export function mapDiscordToSynco(discordPayload: any): WebhookPayload {
  const payload: WebhookPayload = {};
  
  // Contenu principal
  if (discordPayload.content) {
    payload.content = String(discordPayload.content).substring(0, 4096);
  }
  
  // Embeds
  if (discordPayload.embeds && Array.isArray(discordPayload.embeds)) {
    payload.embeds = discordPayload.embeds.slice(0, 10).map(mapDiscordEmbed);
  }
  
  // Mentions (Discord utilise <@user_id>)
  if (discordPayload.allowed_mentions) {
    // Extraire les user IDs des mentions
    const mentions: string[] = [];
    if (discordPayload.allowed_mentions.parse) {
      // Simplification: on ne parse pas les mentions Discord
    }
    payload.mentions = mentions;
  }
  
  // Username et avatar
  if (discordPayload.username) {
    payload.username = String(discordPayload.username).substring(0, 100);
  }
  if (discordPayload.avatar_url) {
    payload.avatar_url = String(discordPayload.avatar_url);
  }
  
  // Attachments
  if (discordPayload.attachments && Array.isArray(discordPayload.attachments)) {
    payload.attachments = discordPayload.attachments.slice(0, 10).map((att: any) => ({
      url: att.url || att.proxy_url || att.attachment || '',
      filename: att.filename,
      size: att.size
    }));
  }
  
  // Marquer comme non chiffré par défaut
  payload.encrypted = false;
  
  // Ajouter le flag Synco
  payload._synco = {
    encrypted: false
  };
  
  return payload;
}

// ============================================
// Mapping GitHub → Synco
// ============================================

/**
 * Formate un message GitHub en embed Synco
 */
function formatGitHubEmbed(
  payload: any,
  type: 'push' | 'issue' | 'pull_request' | 'release' | 'generic'
): Embed {
  const embed: Embed = {
    color: '#333333',
    timestamp: new Date().toISOString()
  };
  
  // Titre et description basés sur l'action
  const repo = payload.repository;
  const repoName = repo ? repo.full_name || repo.name : 'Unknown Repository';
  const repoUrl = repo ? repo.html_url : '#';
  
  switch (type) {
    case 'push':
      const commits = payload.commits || [];
      const commitCount = commits.length;
      const branch = payload.ref?.split('/').pop() || 'unknown';
      
      embed.title = `[${repoName}:${branch}] ${commitCount} new commit(s)`;
      embed.url = payload.compare || repoUrl;
      // embed.color = '#28a745'; 
      
      if (commits.length > 0) {
        embed.description = commits.slice(0, 5).map((commit: any) => {
          const id = commit.id?.substring(0, 7) || 'Unknown';
          const msg = commit.message?.split('\n')[0] || 'No message';
          const truncatedMsg = msg.length > 50 ? msg.substring(0, 47) + '...' : msg;
          const author = commit.author?.name || 'Unknown';
          const url = commit.url || '#';
          return `[\`${id}\`](${url}) ${truncatedMsg} - ${author}`;
        }).join('\n');
      } else {
         embed.description = `**${commitCount} commit(s)** pushed to \`${branch}\` in [${repoName}](${repoUrl})`;
      }
      break;
    
    case 'issue':
      const action = payload.action || 'unknown';
      const issue = payload.issue || {};
      const issueTitle = issue.title || 'Untitled Issue';
      const issueUrl = issue.html_url || '#';
      const issueNumber = issue.number || '0';
      
      embed.title = `📋 Issue ${action}`;
      embed.url = issueUrl;
      
      switch (action) {
        case 'opened':
          embed.color = '#28a745';
          embed.description = `Issue #${issueNumber} **[${issueTitle}](${issueUrl})** was opened in [${repoName}](${repoUrl})`;
          break;
        case 'closed':
          embed.color = '#dc3545';
          embed.description = `Issue #${issueNumber} **[${issueTitle}](${issueUrl})** was closed in [${repoName}](${repoUrl})`;
          break;
        case 'reopened':
          embed.color = '#007bff';
          embed.description = `Issue #${issueNumber} **[${issueTitle}](${issueUrl})** was reopened in [${repoName}](${repoUrl})`;
          break;
        default:
          embed.color = '#6c757d';
          embed.description = `Issue #${issueNumber} **[${issueTitle}](${issueUrl})** ${action} in [${repoName}](${repoUrl})`;
      }
      
      if (payload.sender) {
        embed.author = {
          name: payload.sender.login || 'Unknown',
          icon_url: payload.sender.avatar_url || undefined
        };
      }
      
      if (issue.body) {
        embed.fields = [{
          name: 'Description',
          value: issue.body.substring(0, 1024),
          inline: false
        }];
      }
      break;
    
    case 'pull_request':
      const prAction = payload.action || 'unknown';
      const pr = payload.pull_request || {};
      const prTitle = pr.title || 'Untitled PR';
      const prUrl = pr.html_url || '#';
      const prNumber = pr.number || '0';
      
      embed.title = `📥 Pull Request ${prAction}`;
      embed.url = prUrl;
      
      switch (prAction) {
        case 'opened':
          embed.color = '#28a745';
          embed.description = `PR #${prNumber} **[${prTitle}](${prUrl})** was opened in [${repoName}](${repoUrl})`;
          break;
        case 'closed':
          embed.color = pr.merged ? '#6f42c1' : '#dc3545';
          embed.description = `PR #${prNumber} **[${prTitle}](${prUrl})** was ${pr.merged ? 'merged' : 'closed'} in [${repoName}](${repoUrl})`;
          break;
        case 'reopened':
          embed.color = '#007bff';
          embed.description = `PR #${prNumber} **[${prTitle}](${prUrl})** was reopened in [${repoName}](${repoUrl})`;
          break;
        default:
          embed.color = '#6c757d';
          embed.description = `PR #${prNumber} **[${prTitle}](${prUrl})** ${prAction} in [${repoName}](${repoUrl})`;
      }
      
      if (payload.sender) {
        embed.author = {
          name: payload.sender.login || 'Unknown',
          icon_url: payload.sender.avatar_url || undefined
        };
      }
      break;
    
    case 'release':
      const release = payload.release || {};
      const tagName = release.tag_name || 'v1.0.0';
      const releaseUrl = release.html_url || '#';
      
      embed.title = `🎉 Release ${release.action || 'published'}`;
      embed.color = '#fd7e14';
      embed.url = releaseUrl;
      embed.description = `**${tagName}** released in [${repoName}](${repoUrl})`;
      
      if (release.name) {
        embed.fields = [{
          name: 'Release Name',
          value: release.name,
          inline: true
        }];
      }
      if (release.body) {
        embed.fields = embed.fields || [];
        embed.fields.push({
          name: 'Release Notes',
          value: release.body.substring(0, 1024),
          inline: false
        });
      }
      break;
    
    default:
      embed.title = `⚡ GitHub Event: ${payload.action || 'unknown'}`;
      embed.description = `Event in [${repoName}](${repoUrl})`;
      if (payload.sender) {
        embed.author = {
          name: payload.sender.login || 'Unknown',
          icon_url: payload.sender.avatar_url || undefined
        };
      }
  }
  
  return embed;
}

/**
 * Map un payload GitHub vers le format Synco
 */
export function mapGitHubToSynco(
  githubPayload: any,
  customMappings?: Record<string, string>
): WebhookPayload {
  const payload: WebhookPayload = {};
  
  // Déterminer le type de payload GitHub
  let embedType: 'push' | 'issue' | 'pull_request' | 'release' | 'generic' = 'generic';
  
  if (githubPayload.commits || githubPayload.ref) {
    embedType = 'push';
  } else if (githubPayload.issue) {
    embedType = 'issue';
  } else if (githubPayload.pull_request) {
    embedType = 'pull_request';
  } else if (githubPayload.release) {
    embedType = 'release';
  }
  
  // Créer l'embed
  const embed = formatGitHubEmbed(githubPayload, embedType);
  payload.embeds = [embed];
  
  // Avatar seulement (ne pas écraser le nom du webhook avec le login GitHub)
  if (githubPayload.sender) {
    payload.avatar_url = githubPayload.sender.avatar_url || undefined;
  }
  
  // Marquer comme non chiffré
  payload.encrypted = false;
  
  // Ajouter le flag Synco
  payload._synco = {
    encrypted: false,
    mappings: customMappings
  };
  
  return payload;
}

// ============================================
// Mapping générique → Synco
// ============================================

/**
 * Map un payload générique vers le format Synco
 * Essaye de détecter automatiquement le format
 */
export function mapGenericToSynco(payload: any): WebhookPayload {
  // Si c'est déjà Synco
  if (isSyncoPayload(payload)) {
    return payload;
  }
  
  // Si c'est Discord
  if (isDiscordPayload(payload)) {
    return mapDiscordToSynco(payload);
  }
  
  // Si c'est GitHub
  if (isGitHubPayload(payload)) {
    return mapGitHubToSynco(payload);
  }
  
  // Format générique simple
  const result: WebhookPayload = {
    content: typeof payload === 'object' ? JSON.stringify(payload) : String(payload),
    encrypted: false,
    _synco: { encrypted: false }
  };
  
  // Essayer d'extraire un contenu plus lisible
  if (payload.message) {
    result.content = String(payload.message);
  }
  if (payload.text) {
    result.content = String(payload.text);
  }
  if (payload.title) {
    result.content = `**${payload.title}**\n\n${result.content || ''}`;
  }
  
  return result;
}

// ============================================
// Utilitaires de formatage
// ============================================

/**
 * Formate une couleur pour l'embed
 * Accepte: hex string (#RRGGBB), decimal, ou nombre
 */
export function formatColor(color: string | number | undefined): string | undefined {
  if (!color) return undefined;
  
  if (typeof color === 'number') {
    // Convertir en hex
    return `#${color.toString(16).padStart(6, '0')}`;
  }
  
  if (typeof color === 'string') {
    // Si c'est déjà un hex valide
    if (/^#([0-9A-Fa-f]{6})$/.test(color)) {
      return color.toLowerCase();
    }
    
    // Si c'est un decimal
    if (/^[0-9]+$/.test(color)) {
      const num = parseInt(color, 10);
      return `#${num.toString(16).padStart(6, '0')}`;
    }
  }
  
  return undefined;
}

/**
 * Sanitize du texte pour éviter les attaques XSS
 */
export function sanitizeText(text: string): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\n/g, '<br>')
    .substring(0, 4096);
}

/**
 * Sanitize du Markdown pour éviter les injections
 */
export function sanitizeMarkdown(text: string): string {
  if (!text) return '';
  
  // Retirer les balises script
  text = text.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
  
  // Retirer les balises HTML
  text = text.replace(/<[^>]*>/g, '');
  
  return text.substring(0, 4096);
}
