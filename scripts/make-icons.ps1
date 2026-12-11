# Draws the AiHub app icon (a hub with five linked nodes on a blue-violet tile) at the sizes Chrome needs to install the app.
param([string] $OutputFolder = (Join-Path (Split-Path -Parent $PSScriptRoot) 'src/web/public/icons'))

Add-Type -AssemblyName System.Drawing

function New-AiHubIcon([int] $size) {
    $bitmap = New-Object System.Drawing.Bitmap $size, $size
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.Clear([System.Drawing.Color]::Transparent)

    $scale = $size / 512.0
    $radius = 112 * $scale
    $tile = New-Object System.Drawing.Drawing2D.GraphicsPath
    $diameter = $radius * 2
    $edge = $size - 1
    $tile.AddArc(0, 0, $diameter, $diameter, 180, 90)
    $tile.AddArc($edge - $diameter, 0, $diameter, $diameter, 270, 90)
    $tile.AddArc($edge - $diameter, $edge - $diameter, $diameter, $diameter, 0, 90)
    $tile.AddArc(0, $edge - $diameter, $diameter, $diameter, 90, 90)
    $tile.CloseFigure()
    $tileBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.Point 0, 0), (New-Object System.Drawing.Point $size, $size), ([System.Drawing.Color]::FromArgb(255, 47, 91, 211)), ([System.Drawing.Color]::FromArgb(255, 122, 79, 214))
    $graphics.FillPath($tileBrush, $tile)

    $centre = $size / 2.0
    $orbit = 150 * $scale
    $linkPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(200, 255, 255, 255)), (18 * $scale)
    $whiteBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
    $nodeRadius = 38 * $scale
    for ($nodeIndex = 0; $nodeIndex -lt 5; $nodeIndex++) {
        $angle = (-90 + $nodeIndex * 72) * [Math]::PI / 180
        $nodeX = $centre + $orbit * [Math]::Cos($angle)
        $nodeY = $centre + $orbit * [Math]::Sin($angle)
        $graphics.DrawLine($linkPen, [float] $centre, [float] $centre, [float] $nodeX, [float] $nodeY)
        $graphics.FillEllipse($whiteBrush, [float] ($nodeX - $nodeRadius), [float] ($nodeY - $nodeRadius), [float] ($nodeRadius * 2), [float] ($nodeRadius * 2))
    }

    $hubRadius = 72 * $scale
    $graphics.FillEllipse($whiteBrush, [float] ($centre - $hubRadius), [float] ($centre - $hubRadius), [float] ($hubRadius * 2), [float] ($hubRadius * 2))
    $graphics.Dispose()
    return $bitmap
}

foreach ($size in 32, 192, 512) {
    $icon = New-AiHubIcon $size
    $icon.Save((Join-Path $OutputFolder "aihub-$size.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $icon.Dispose()
}
