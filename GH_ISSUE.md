# Support `.gemini/.env` Files for Environment Variables

## Problem

The gemini-plugin-cc currently doesn't load environment variables from `.env` files when checking authentication status or spawning Gemini CLI processes. Users who create `~/.gemini/.env` with their `GEMINI_API_KEY` find that the plugin doesn't detect the key because it only reads from `process.env`.

### Current Behavior

When running `/gemini:setup --verify`, users see:
```
❌ Auth: Gemini API key selected in settings, but GEMINI_API_KEY env var is unset
```

Even when they have created `~/.gemini/.env` with:
```bash
GEMINI_API_KEY="their-api-key"
```

### Expected Behavior

The plugin should automatically load environment variables from:
- `~/.gemini/.env` (user-level configuration)
- `<repo>/.gemini/.env` (project-level configuration)

This matches user expectations and aligns with how the Gemini CLI itself handles configuration.

## Root Cause

The plugin only checks `process.env` directly and never loads `.env` files:

1. **Authentication check** (`getGeminiAuthStatus` in `lib/gemini.mjs:497`):
   ```javascript
   loggedIn = Boolean(env.GEMINI_API_KEY);
   ```

2. **Process spawning** (`SpawnedAcpClient` in `lib/acp-client.mjs:216`):
   ```javascript
   env: this.options.env ?? process.env
   ```

Neither location loads variables from `.env` files, so environment variables must be manually exported in the shell.

## Proposed Solution

### 1. Create `.env` File Parser Module

**File**: `plugins/gemini/scripts/lib/dotenv.mjs`

Implement a simple `.env` parser that:
- Parses `KEY=value` format with support for comments, quotes, and whitespace
- Loads and merges environment variables from multiple sources
- Handles common edge cases (empty lines, `export` prefix, etc.)

**Key functions**:
```javascript
export function parseEnvFile(filePath)
export function loadGeminiEnv(cwd)
```

### 2. Update Authentication Detection

**File**: `plugins/gemini/scripts/lib/gemini.mjs`

Modify `getGeminiAuthStatus()` to:
- Load `.env` files before checking credentials
- Merge loaded variables with `process.env`
- Indicate source of credentials in return value (for debugging)

### 3. Update Process Spawning

**Files**:
- `plugins/gemini/scripts/lib/gemini.mjs` (`verifyGeminiConnectivity`)
- `plugins/gemini/scripts/lib/acp-client.mjs` (`SpawnedAcpClient`)

Ensure spawned Gemini CLI processes receive the merged environment including `.env` variables.

### 4. Update Setup Command

**File**: `plugins/gemini/scripts/gemini-companion.mjs`

Modify `buildSetupReport()` to:
- Load `.env` files before status check
- Show which `.env` files were found/loaded
- Provide helpful guidance if files exist but have issues

### 5. Update Setup Report Rendering

**File**: `plugins/gemini/scripts/lib/render.mjs`

Display `.env` file status in setup output for transparency.

## Implementation Details

### Environment Variable Precedence

When multiple sources exist, use this precedence order:
1. `process.env` (shell exports) - highest priority
2. `<repo>/.gemini/.env` (project-level)
3. `~/.gemini/.env` (user-level) - lowest priority

This allows shell exports to override file-based configs.

### Security Considerations

- Only load Gemini-specific variables: `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`
- Check file permissions and warn if world-readable
- `.env` files already in `.gitignore` (lines 27-33)
- Document best practices for API key storage

### Files to Modify

1. **New**: `plugins/gemini/scripts/lib/dotenv.mjs` - .env parser
2. **Update**: `plugins/gemini/scripts/lib/gemini.mjs` - auth detection
3. **Update**: `plugins/gemini/scripts/lib/acp-client.mjs` - process spawning
4. **Update**: `plugins/gemini/scripts/gemini-companion.mjs` - setup command
5. **Update**: `plugins/gemini/scripts/lib/render.mjs` - setup report
6. **Update**: `README.md` - document feature
7. **Update**: `plugins/gemini/commands/setup.md` - document usage
8. **New**: `tests/dotenv.test.mjs` - test .env parsing
9. **Update**: `tests/auth-status.test.mjs` - test auth with .env

### Documentation Updates

Add to README.md:
- Explanation of `.env` file support
- Example `.env` file format
- Precedence rules
- Security best practices

Provide `.env.example`:
```bash
# Gemini API Key (get from https://aistudio.google.com/apikey)
GEMINI_API_KEY=your-api-key-here

# OR Google API Key
# GOOGLE_API_KEY=your-google-api-key

# OR Vertex AI Configuration
# GOOGLE_CLOUD_PROJECT=your-project-id
# GOOGLE_CLOUD_LOCATION=us-central1
```

## Testing

Add comprehensive tests:

**`tests/dotenv.test.mjs`**:
- Parse valid `.env` file formats
- Handle comments and empty lines
- Handle quoted values
- Merge multiple `.env` files with correct precedence
- Gracefully handle missing or malformed files

**`tests/auth-status.test.mjs`**:
- Auth detection with `.env` file
- Project-level `.env` overrides user-level
- Shell env overrides `.env` file

## Questions for Discussion

1. **Scope**: Support only `~/.gemini/.env`, or both user-level and project-level?
   - Recommendation: Both, with project-level taking precedence over user-level

2. **Variable filtering**: Load all variables or only Gemini-specific ones?
   - Recommendation: Only Gemini-specific for security

3. **Transparency**: Should we log which `.env` files are loaded?
   - Recommendation: Yes, show in `--verify` output for debugging

4. **Permissions**: Should we validate file permissions?
   - Recommendation: Yes, warn if world-readable

## Alternative Approaches Considered

1. **Use `dotenv` npm package** - Adds external dependency
2. **Only support user-level `.env`** - Simpler but less flexible
3. **Auto-create `.env` from `settings.json`** - More complex, mixes config sources
4. **Support only during `--verify`** - Doesn't solve the core problem

## Benefits

- ✅ Matches user expectations (similar to how many CLIs work)
- ✅ Easier setup (no need to manually export in shell profile)
- ✅ Supports both user-level and project-level configuration
- ✅ No breaking changes to existing functionality
- ✅ Maintains security (files already in `.gitignore`)

## Acceptance Criteria

- [ ] `.env` files are loaded from `~/.gemini/.env` and `<repo>/.gemini/.env`
- [ ] Correct precedence: shell env > project .env > user .env
- [ ] `getGeminiAuthStatus()` detects API keys from `.env` files
- [ ] Spawned Gemini processes receive merged environment
- [ ] Setup report shows which `.env` files are loaded
- [ ] Comprehensive tests cover all scenarios
- [ ] Documentation explains `.env` file usage and best practices
- [ ] No regression in existing functionality
