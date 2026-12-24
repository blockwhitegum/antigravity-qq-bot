import AppKit
import CoreGraphics
import Foundation

let args = CommandLine.arguments
let outIconset = args.count > 1 ? args[1] : "/tmp/AppIcon.iconset"
let fm = FileManager.default
try? fm.removeItem(atPath: outIconset)
try fm.createDirectory(atPath: outIconset, withIntermediateDirectories: true)

func drawIcon(size: Int, to filePath: String) throws {
    let s = CGFloat(size)
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!

    NSGraphicsContext.saveGraphicsState()
    let ctx = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = ctx
    let cg = ctx.cgContext

    let inset = s * 0.08
    let rect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let radius = rect.width * 0.24
    let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
    path.addClip()

    // Deep aurora gradient background
    let grad = NSGradient(colors: [
        NSColor(calibratedRed: 0.04, green: 0.06, blue: 0.16, alpha: 1.0),
        NSColor(calibratedRed: 0.14, green: 0.16, blue: 0.44, alpha: 1.0),
        NSColor(calibratedRed: 0.08, green: 0.56, blue: 0.85, alpha: 1.0),
    ])!
    grad.draw(in: rect, angle: -45)

    // Soft teal glow orb
    cg.saveGState()
    let glowColor = CGColor(red: 0.22, green: 0.90, blue: 0.78, alpha: 0.35)
    let glowSpace = CGColorSpaceCreateDeviceRGB()
    let glowGrad = CGGradient(colorsSpace: glowSpace, colors: [glowColor, CGColor(red: 0, green: 0, blue: 0, alpha: 0)] as CFArray, locations: [0, 1])!
    cg.drawRadialGradient(
        glowGrad,
        startCenter: CGPoint(x: s * 0.72, y: s * 0.74), startRadius: 0,
        endCenter: CGPoint(x: s * 0.72, y: s * 0.74), endRadius: s * 0.42,
        options: []
    )
    cg.restoreGState()

    // Crisp rounded inner highlight border
    let borderPath = NSBezierPath(roundedRect: rect.insetBy(dx: s * 0.012, dy: s * 0.012), xRadius: radius * 0.96, yRadius: radius * 0.96)
    NSColor.white.withAlphaComponent(0.28).setStroke()
    borderPath.lineWidth = max(1, s * 0.02)
    borderPath.stroke()

    // Bold "QQ" monogram
    let font = NSFont.systemFont(ofSize: s * 0.36, weight: .black)
    let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: NSColor.white,
    ]
    let str = NSAttributedString(string: "QQ", attributes: attrs)
    let strSize = str.size()
    let origin = CGPoint(x: (s - strSize.width) / 2, y: (s - strSize.height) / 2 + s * 0.01)
    str.draw(at: origin)

    NSGraphicsContext.restoreGraphicsState()

    let png = rep.representation(using: .png, properties: [:])!
    try png.write(to: URL(fileURLWithPath: filePath))
}

let specs: [(Int, String)] = [
    (16, "icon_16x16.png"),
    (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"),
    (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"),
    (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"),
    (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"),
    (1024, "icon_512x512@2x.png"),
]

for (px, name) in specs {
    try drawIcon(size: px, to: "\(outIconset)/\(name)")
}
print("Generated iconset at \(outIconset)")
