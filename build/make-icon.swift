// Draws Kobzar's retro-80s app icon (a kobza in front of a neon slide screen at sunset) as a 1024 px PNG.
// Usage: swift build/make-icon.swift <output.png>
import AppKit

let S: CGFloat = 1024
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon-1024.png"

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
            blue: CGFloat(hex & 0xff) / 255, alpha: a)
}
func gradient(_ stops: [(UInt32, CGFloat)]) -> CGGradient {
    CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB),
               colors: stops.map { rgb($0.0) } as CFArray, locations: stops.map { $0.1 })!
}

let ctx = CGContext(data: nil, width: Int(S), height: Int(S), bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.translateBy(x: 0, y: S); ctx.scaleBy(x: 1, y: -1) // top-down coordinates

// macOS icon grid: 824 px rounded square with a soft drop shadow.
let tile = CGRect(x: 100, y: 92, width: 824, height: 824)
let tilePath = CGPath(roundedRect: tile, cornerWidth: 185, cornerHeight: 185, transform: nil)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: 10), blur: 24, color: rgb(0x000000, 0.45))
ctx.addPath(tilePath); ctx.setFillColor(rgb(0x0b0425)); ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(tilePath); ctx.clip()

let horizon: CGFloat = 680

// Night sky and stars.
ctx.drawLinearGradient(gradient([(0x07021a, 0), (0x1e0846, 0.6), (0x4a0f5e, 1)]),
                       start: CGPoint(x: 0, y: tile.minY), end: CGPoint(x: 0, y: horizon), options: [])
ctx.setFillColor(rgb(0xffffff, 0.85))
for (x, y, r) in [(170, 180, 3.5), (260, 130, 2.5), (850, 150, 3), (880, 260, 2.5), (150, 330, 2.5),
                  (620, 125, 2.5), (420, 140, 2), (870, 420, 2)] as [(CGFloat, CGFloat, CGFloat)] {
    ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r))
}

// The slide screen: a sunset inside a neon frame.
let screen = CGRect(x: 196, y: 200, width: 632, height: 380)
let screenPath = CGPath(roundedRect: screen, cornerWidth: 26, cornerHeight: 26, transform: nil)
ctx.saveGState()
ctx.addPath(screenPath); ctx.clip()
let screenSky = gradient([(0x2a0a52, 0), (0x7a1470, 0.6), (0xe0337f, 1)])
ctx.drawLinearGradient(screenSky, start: CGPoint(x: 0, y: screen.minY), end: CGPoint(x: 0, y: screen.maxY), options: [])
let sunC = CGPoint(x: 560, y: 520), sunR: CGFloat = 190
let sunRect = CGRect(x: sunC.x - sunR, y: sunC.y - sunR, width: 2 * sunR, height: 2 * sunR)
ctx.saveGState()
ctx.addEllipse(in: sunRect); ctx.clip()
ctx.drawLinearGradient(gradient([(0xfff275, 0), (0xffb347, 0.4), (0xff5e62, 0.72), (0xff2d95, 1)]),
                       start: CGPoint(x: 0, y: sunRect.minY), end: CGPoint(x: 0, y: sunRect.maxY), options: [])
var y: CGFloat = sunC.y - 40, gap: CGFloat = 6
var bands: [CGRect] = []
while y < screen.maxY { bands.append(CGRect(x: sunRect.minX, y: y, width: 2 * sunR, height: gap)); y += gap + 22; gap += 4 }
ctx.addRects(bands); ctx.clip()
ctx.drawLinearGradient(screenSky, start: CGPoint(x: 0, y: screen.minY), end: CGPoint(x: 0, y: screen.maxY), options: [])
ctx.restoreGState()
// Slide "title" bars, top left of the screen.
ctx.setFillColor(rgb(0xffffff, 0.9))
ctx.fill(CGRect(x: screen.minX + 44, y: screen.minY + 48, width: 190, height: 22))
ctx.setFillColor(rgb(0xffffff, 0.55))
ctx.fill(CGRect(x: screen.minX + 44, y: screen.minY + 88, width: 130, height: 14))
ctx.fill(CGRect(x: screen.minX + 44, y: screen.minY + 114, width: 160, height: 14))
ctx.restoreGState()
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 26, color: rgb(0x2de2ff))
ctx.addPath(screenPath); ctx.setStrokeColor(rgb(0x5ff0ff)); ctx.setLineWidth(12); ctx.strokePath()
ctx.restoreGState()
// Screen stand.
ctx.setFillColor(rgb(0x5ff0ff, 0.8))
ctx.fill(CGRect(x: 505, y: screen.maxY + 6, width: 14, height: horizon - screen.maxY - 6))

// Ground and neon grid.
ctx.saveGState()
ctx.clip(to: CGRect(x: 0, y: horizon, width: S, height: S - horizon))
ctx.drawLinearGradient(gradient([(0x1c0438, 0), (0x07010f, 1)]),
                       start: CGPoint(x: 0, y: horizon), end: CGPoint(x: 0, y: tile.maxY), options: [])
ctx.setShadow(offset: .zero, blur: 14, color: rgb(0xff2d95))
ctx.setStrokeColor(rgb(0xff6ab8)); ctx.setLineWidth(5)
let vp = CGPoint(x: 512, y: horizon - 40)
for i in -9...9 {
    let bottomX = 512 + CGFloat(i) * 150
    let t = (horizon - vp.y) / (tile.maxY + 40 - vp.y)
    ctx.move(to: CGPoint(x: vp.x + (bottomX - vp.x) * t, y: horizon))
    ctx.addLine(to: CGPoint(x: bottomX, y: tile.maxY + 40))
}
ctx.strokePath()
for k in 1...7 {
    let d = CGFloat(k)
    let gy = horizon + 6 * d * d + 8 * d
    ctx.move(to: CGPoint(x: 0, y: gy)); ctx.addLine(to: CGPoint(x: S, y: gy))
}
ctx.strokePath()
ctx.restoreGState()
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 20, color: rgb(0x2de2ff))
ctx.setStrokeColor(rgb(0x8ff6ff)); ctx.setLineWidth(5)
ctx.move(to: CGPoint(x: 0, y: horizon)); ctx.addLine(to: CGPoint(x: S, y: horizon)); ctx.strokePath()
ctx.restoreGState()

// The kobza, leaning across the scene (neck up and to the right).
ctx.saveGState()
ctx.translateBy(x: 360, y: 668)
ctx.scaleBy(x: 0.9, y: 0.9)
ctx.rotate(by: 0.62)
// Pegbox and neck.
let neck = CGRect(x: -30, y: -560, width: 60, height: 420)
let peg = CGPath(roundedRect: CGRect(x: -44, y: -660, width: 88, height: 120), cornerWidth: 22, cornerHeight: 22, transform: nil)
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 22, color: rgb(0xff2d95))
ctx.setFillColor(rgb(0x1a0633))
ctx.addPath(peg); ctx.addRect(neck); ctx.fillPath()
ctx.restoreGState()
ctx.setStrokeColor(rgb(0xff6ab8)); ctx.setLineWidth(6)
ctx.addPath(peg); ctx.addRect(neck); ctx.strokePath()
// Tuning pegs.
ctx.setFillColor(rgb(0xffd400))
for py in stride(from: CGFloat(-640), through: -570, by: 35) {
    ctx.fillEllipse(in: CGRect(x: -64, y: py - 9, width: 18, height: 18))
    ctx.fillEllipse(in: CGRect(x: 46, y: py - 9, width: 18, height: 18))
}
// Body: a rounded pear shape.
let body = CGMutablePath()
body.move(to: CGPoint(x: 0, y: -200))
body.addCurve(to: CGPoint(x: 165, y: 30), control1: CGPoint(x: 90, y: -200), control2: CGPoint(x: 165, y: -100))
body.addCurve(to: CGPoint(x: 0, y: 210), control1: CGPoint(x: 165, y: 140), control2: CGPoint(x: 90, y: 210))
body.addCurve(to: CGPoint(x: -165, y: 30), control1: CGPoint(x: -90, y: 210), control2: CGPoint(x: -165, y: 140))
body.addCurve(to: CGPoint(x: 0, y: -200), control1: CGPoint(x: -165, y: -100), control2: CGPoint(x: -90, y: -200))
body.closeSubpath()
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 34, color: rgb(0xff2d95))
ctx.addPath(body); ctx.setFillColor(rgb(0x1a0633)); ctx.fillPath()
ctx.restoreGState()
ctx.saveGState()
ctx.addPath(body); ctx.clip()
ctx.drawLinearGradient(gradient([(0xff8a3d, 0), (0xff2d95, 0.55), (0x7a1470, 1)]),
                       start: CGPoint(x: -160, y: -200), end: CGPoint(x: 160, y: 210), options: [])
ctx.restoreGState()
ctx.addPath(body); ctx.setStrokeColor(rgb(0xffd0e8)); ctx.setLineWidth(6); ctx.strokePath()
// Rosette around the sound hole.
let hole = CGPoint(x: 0, y: -30)
ctx.setFillColor(rgb(0xffd400))
for i in 0..<16 {
    let a = CGFloat(i) / 16 * 2 * .pi
    let p = CGPoint(x: hole.x + cos(a) * 66, y: hole.y + sin(a) * 66)
    ctx.fillEllipse(in: CGRect(x: p.x - 7, y: p.y - 7, width: 14, height: 14))
}
ctx.setFillColor(rgb(0x14032a))
ctx.fillEllipse(in: CGRect(x: hole.x - 46, y: hole.y - 46, width: 92, height: 92))
// Bridge and strings.
ctx.setFillColor(rgb(0x14032a))
ctx.fill(CGRect(x: -50, y: 104, width: 100, height: 16))
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 8, color: rgb(0x2de2ff))
ctx.setStrokeColor(rgb(0xb8faff)); ctx.setLineWidth(3.5)
for sx in [-21, -7, 7, 21] as [CGFloat] {
    ctx.move(to: CGPoint(x: sx, y: 112)); ctx.addLine(to: CGPoint(x: sx * 0.7, y: -560))
}
ctx.strokePath()
ctx.restoreGState()
ctx.restoreGState()

ctx.restoreGState() // end tile clip

// Thin neon rim.
ctx.addPath(CGPath(roundedRect: tile.insetBy(dx: 3, dy: 3), cornerWidth: 182, cornerHeight: 182, transform: nil))
ctx.setStrokeColor(rgb(0x5ff0ff, 0.5)); ctx.setLineWidth(4); ctx.strokePath()

let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
print("Wrote \(out)")
