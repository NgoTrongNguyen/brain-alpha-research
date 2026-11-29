param(
    [Parameter(Mandatory)]
    [ValidateSet('Load', 'Save')]
    [string] $Action,
    [string] $ConfigPath = (Join-Path $env:LOCALAPPDATA 'AlphaWqb\telegram-remote.json')
)

$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -AssemblyName System.Security
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser

# The hex and UTF-16LE format matches the original PowerShell launcher.
function Protect-Setting([string] $Value) {
    $bytes = [Text.Encoding]::Unicode.GetBytes($Value)
    try {
        $encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)
        return [BitConverter]::ToString($encrypted).Replace('-', '').ToLowerInvariant()
    }
    finally { [Array]::Clear($bytes, 0, $bytes.Length) }
}

function Read-ProtectedSetting([string] $Value) {
    if ($Value -notmatch '^(?:[a-fA-F0-9]{2})+$') { throw 'Invalid encrypted setting.' }
    $encrypted = [byte[]]::new($Value.Length / 2)
    for ($i = 0; $i -lt $encrypted.Length; $i++) {
        $encrypted[$i] = [Convert]::ToByte($Value.Substring($i * 2, 2), 16)
    }
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $null, $scope)
    try { return [Text.Encoding]::Unicode.GetString($bytes) }
    finally { [Array]::Clear($bytes, 0, $bytes.Length) }
}

if ($Action -eq 'Load') {
    if (![IO.File]::Exists($ConfigPath)) {
        [Console]::Write('null')
        return
    }
    $stored = [IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
    $botToken = $null
    if ($stored.token -is [string] -and $stored.token) {
        $botToken = Read-ProtectedSetting $stored.token
    }
    $settings = @{
        email = $stored.email
        accountId = $stored.accountId
        chatId = $stored.chatId
        password = Read-ProtectedSetting $stored.password
        botToken = $botToken
    }
    [Console]::Write(($settings | ConvertTo-Json -Compress))
    return
}

$settings = [Console]::In.ReadToEnd() | ConvertFrom-Json
$temporary = $ConfigPath + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
try {
    $encryptedToken = $null
    if ($settings.botToken) { $encryptedToken = Protect-Setting $settings.botToken }
    $stored = @{
        email = $settings.email
        accountId = $settings.accountId
        chatId = $settings.chatId
        password = Protect-Setting $settings.password
        token = $encryptedToken
    }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($ConfigPath))
    [IO.File]::WriteAllText($temporary, ($stored | ConvertTo-Json -Compress), $utf8)
    if ([IO.File]::Exists($ConfigPath)) {
        [IO.File]::Replace($temporary, $ConfigPath, [NullString]::Value)
    }
    else {
        [IO.File]::Move($temporary, $ConfigPath)
    }
}
finally {
    [IO.File]::Delete($temporary)
}
