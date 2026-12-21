param([Parameter(Mandatory)][ValidateSet('A','B','serve','pair','worker','test','status')][string]$Action,
      [string]$Address='192.168.0.54')
$ErrorActionPreference='Stop'
$cli=Join-Path $PSScriptRoot '../bin/cluster.js'
$dir=Join-Path $env:LOCALAPPDATA 'MultiAgent-LAN-7412115'
if (!(Test-Path $dir)) { New-Item -ItemType Directory $dir | Out-Null }
Push-Location $dir
try {
  if ([int](node -p 'process.versions.node.split(".")[0]') -lt 24) { throw 'Install Node.js 24 first' }
  Write-Host "Local folder: $dir"
  if ($Action -in 'A','B') {
    if ([ipaddress]::Parse($Address).AddressFamily -ne 'InterNetwork') {throw 'IPv4 required'}
    if ((Test-Path A.key) -or (Test-Path B.key)) {throw 'Already initialized. Do not overwrite local keys.'}
    $ssl=(Get-Command openssl.exe -ErrorAction SilentlyContinue).Source
    if (!$ssl) { $ssl=Join-Path (Split-Path (Get-Command git.exe).Source) '../usr/bin/openssl.exe' }
    $opts=@('req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','7','-subj',"/CN=$Action",'-keyout',"$Action.key",'-out',"$Action.crt")
    if ($Action -eq 'A') { $opts+=@('-addext',"subjectAltName=IP:$Address") }
    & $ssl @opts
    if ($LASTEXITCODE) {throw 'Certificate generation failed'}
    if ($Action -eq 'A') {
      @{key='A.key';cert='A.crt';ca='B.crt';db='cluster.db';host=$Address;port=8443} | ConvertTo-Json | Set-Content a.json -Encoding ascii
    } else {
      [guid]::NewGuid().ToString() | Set-Content challenge.txt -Encoding ascii
      @{key='B.key';cert='B.crt';ca='A.crt';url="https://${Address}:8443";pauseFile='PAUSE';file='challenge.txt'} | ConvertTo-Json | Set-Content b.json -Encoding ascii
      Write-Host "Expected SHA256: $((Get-FileHash challenge.txt).Hash)"
    }
    Write-Host "Share ONLY $Action.crt. Compare its SHA256 on both machines:"
    Get-FileHash "$Action.crt" | Format-List Hash,Path
    return
  }
  switch ($Action) {
    'serve' {node $cli serve a.json}
    'pair' {node $cli pair a.json B B.crt}
    'worker' {node $cli worker b.json}
    'status' {node $cli status a.json}
    'test' {
      node $cli devices a.json
      node $cli submit a.json B resources
      if ($LASTEXITCODE) {throw 'Submission failed'}
      node $cli submit a.json B sha256
      Write-Host 'Run status after the worker records both jobs.'
    }
  }
  if ($LASTEXITCODE) {throw 'Cluster command failed'}
} finally { Pop-Location }
