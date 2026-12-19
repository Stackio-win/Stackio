Get-Content .dev.vars | Where-Object { $_ -match "^[A-Z_]+=" } | ForEach-Object { $k,$v = $_ -split "=",2; Set-Item -Path "env:$k" -Value $v }
$env:CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB = $env:DATABASE_URL
npx wrangler dev
