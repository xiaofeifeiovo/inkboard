import CoreGraphics
import Foundation

public struct StrokeColor: Equatable, Hashable, Codable {
    public var red: UInt8
    public var green: UInt8
    public var blue: UInt8
    public var alpha: UInt8

    public init(red: UInt8, green: UInt8, blue: UInt8, alpha: UInt8 = 255) {
        self.red = red
        self.green = green
        self.blue = blue
        self.alpha = alpha
    }

    public init?(hex: String) {
        let trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        let digits = trimmed.dropFirst(trimmed.hasPrefix("#") ? 1 : 0)
        guard digits.utf8.count == 6 || digits.utf8.count == 8,
              digits.allSatisfy({ $0.isASCII && $0.isHexDigit }),
              let value = UInt32(digits, radix: 16) else { return nil }
        let rgba = digits.utf8.count == 6 ? (value << 8) | 255 : value
        self.init(red: UInt8(truncatingIfNeeded: rgba >> 24), green: UInt8(truncatingIfNeeded: rgba >> 16),
                  blue: UInt8(truncatingIfNeeded: rgba >> 8), alpha: UInt8(truncatingIfNeeded: rgba))
    }

    public var hexString: String {
        let rgb = String(format: "#%02X%02X%02X", red, green, blue)
        return alpha == 255 ? rgb : rgb + String(format: "%02X", alpha)
    }

    public var cgColor: CGColor {
        CGColor(srgbRed: CGFloat(red) / 255, green: CGFloat(green) / 255,
                blue: CGFloat(blue) / 255, alpha: CGFloat(alpha) / 255)
    }

    public static let black = StrokeColor(red: 0, green: 0, blue: 0)
}

/// One sample of ink in canvas coordinates (y grows downward, like the on-screen canvas).
public struct InkPoint: Equatable {
    public var x: CGFloat
    public var y: CGFloat
    /// Normalised pen pressure, 0...1.
    public var pressure: CGFloat

    public init(x: CGFloat, y: CGFloat, pressure: CGFloat) {
        self.x = x
        self.y = y
        self.pressure = pressure
    }

    public init(_ location: CGPoint, pressure: CGFloat) {
        self.init(x: location.x, y: location.y, pressure: pressure)
    }

    public var location: CGPoint { CGPoint(x: x, y: y) }
}

/// A finished pen stroke. `points` are already smoothed and densely resampled
/// (about one point per screen pixel), so erasing and hit-testing can work point by point.
public struct Stroke: Identifiable {
    public let id: UUID
    /// Nominal pen width (diameter at medium pressure).
    public let width: CGFloat
    public let color: StrokeColor
    public private(set) var points: [InkPoint]
    /// Cached fill path (see `StrokeGeometry`).
    public private(set) var path: CGPath
    /// Bounds of the inked area, including the stroke's thickness.
    public private(set) var bounds: CGRect

    public init(id: UUID = UUID(), points: [InkPoint], width: CGFloat, color: StrokeColor = .black) {
        precondition(!points.isEmpty, "A stroke needs at least one point")
        self.id = id
        self.width = width
        self.color = color
        self.points = points
        self.path = StrokeGeometry.path(for: points, width: width)
        self.bounds = StrokeGeometry.bounds(of: points, width: width)
    }

    public func radius(at point: InkPoint) -> CGFloat {
        StrokeGeometry.radius(pressure: point.pressure, width: width)
    }

    public mutating func translate(dx: CGFloat, dy: CGFloat) {
        guard dx != 0 || dy != 0 else { return }
        for i in points.indices {
            points[i].x += dx
            points[i].y += dy
        }
        var transform = CGAffineTransform(translationX: dx, y: dy)
        path = path.copy(using: &transform) ?? StrokeGeometry.path(for: points, width: width)
        bounds = bounds.offsetBy(dx: dx, dy: dy)
    }

    public func translated(dx: CGFloat, dy: CGFloat) -> Stroke {
        var copy = self
        copy.translate(dx: dx, dy: dy)
        return copy
    }
}

extension Sequence where Element == Stroke {
    /// Union of all stroke bounds, or `.null` when empty.
    public var unionBounds: CGRect {
        reduce(CGRect.null) { $0.union($1.bounds) }
    }
}
