param(
    [ValidateRange(1, 100)]
    [int] $Limit = 3,

    [ValidateSet('TOP3000', 'TOP1000')]
    [string] $Universe = 'TOP3000',

    [ValidateRange(1, 100)]
    [int] $Target,

    [ValidateRange(1, 3600)]
    [int] $WaitSeconds,

    [ValidateRange(1, 3)]
    [int] $Parallel,

    [ValidateSet('v2', 'legacy')]
    [string] $Engine = 'v2',

    [ValidateSet('auto', 'compact', 'balanced', 'deep')]
    [string] $Complexity,

    [switch] $NewTarget,

    [switch] $AutoSubmit,
    [switch] $GoodOnly,
    [switch] $Telegram,

    [switch] $Watch
)

$launchArguments = @('research.mjs', 'run', '--limit', $Limit, '--universe', $Universe, '--engine', $Engine)
if ($Complexity) {
    $launchArguments += @('--complexity', $Complexity)
}
if ($PSBoundParameters.ContainsKey('WaitSeconds')) {
    $launchArguments += @('--wait', $WaitSeconds)
}
if ($PSBoundParameters.ContainsKey('Parallel')) {
    $launchArguments += @('--parallel', $Parallel)
}
if ($PSBoundParameters.ContainsKey('Target')) {
    $launchArguments += @('--target', $Target)
}
elseif ($NewTarget) {
    throw '-NewTarget requires -Target.'
}
if ($NewTarget) {
    $launchArguments += '--new-target'
}
if ($AutoSubmit) {
    $launchArguments += '--auto-submit'
}
if ($GoodOnly) {
    $launchArguments += '--good-only'
}
if ($Telegram) {
    $launchArguments += '--telegram'
}
if ($Watch) {
    $launchArguments += '--watch'
}

$needsEmail = [string]::IsNullOrWhiteSpace($env:BRAIN_EMAIL)
$needsPassword = [string]::IsNullOrWhiteSpace($env:BRAIN_PASSWORD)
$exitCode = 1

Push-Location -LiteralPath $PSScriptRoot
try {
    if ($needsEmail) {
        $env:BRAIN_EMAIL = Read-Host 'Email BRAIN'
    }
    if ($needsPassword) {
        $secureInput = Read-Host 'Mật khẩu BRAIN' -AsSecureString
        $passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureInput)
        try {
            $env:BRAIN_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
        }
        finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
            $secureInput.Dispose()
        }
    }
    & node @launchArguments
    $exitCode = $LASTEXITCODE
}
finally {
    if ($needsEmail) {
        $env:BRAIN_EMAIL = $null
    }
    if ($needsPassword) {
        $env:BRAIN_PASSWORD = $null
    }
    Pop-Location
}

exit $exitCode
