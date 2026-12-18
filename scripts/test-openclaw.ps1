# Run only with the official unpacked Windows x64 release v2026.12.8.
param([Parameter(Mandatory)][string] $Suite)
$ErrorActionPreference = 'Stop'
$dll = (Resolve-Path (Join-Path $Suite 'OpenClaw.Shared.dll')).Path
if ((Get-FileHash $dll).Hash -ne '623403E69747DAE733045D1BD17D5ADBD0C07BEA612CC47DA1FC9AA4111C55DC') {
  throw 'Unexpected OpenClaw.Shared.dll'
}
$version = (Get-Item $dll).VersionInfo.ProductVersion.Split('+')[0]
[void][Reflection.Assembly]::LoadFrom($dll)
$log = [OpenClaw.Shared.NullLogger]::new()
$caps = [Collections.Generic.List[OpenClaw.Shared.INodeCapability]]::new()
$caps.Add([OpenClaw.Shared.Capabilities.DeviceCapability]::new($log, $null))
$factory = $caps.GetType().GetMethod('ToArray').CreateDelegate(
  [Func[Collections.Generic.IReadOnlyList[OpenClaw.Shared.INodeCapability]]], $caps)
$bridge = [OpenClaw.Shared.Mcp.McpToolBridge]::new($factory,$log,'openclaw-tray-mcp',$version)
$probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$probe.Start()
$port = $probe.LocalEndpoint.Port
$probe.Stop()
$key = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$server = [OpenClaw.Shared.Mcp.McpHttpServer]::new($bridge,$port,$log,$key)
try {
  $server.Start()
  Push-Location (Split-Path $PSScriptRoot -Parent)
  try {
    $key | node "$PSScriptRoot/openclaw-live.js" $port
    if ($LASTEXITCODE -ne 0) { throw 'Live integration failed' }
  } finally { Pop-Location }
} finally {
  $server.Dispose()
}
