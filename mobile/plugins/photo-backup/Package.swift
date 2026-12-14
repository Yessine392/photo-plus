// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "PhotoplusBackup",
    platforms: [.iOS(.v16)],
    products: [
        .library(
            name: "PhotoplusBackup",
            targets: ["PhotoBackupPlugin"])
    ],
    dependencies: [
        .package(name: "capacitor-ios", path: "../../ios/App/CapApp-SPM/symlinks/capacitor-ios")
    ],
    targets: [
        .target(
            name: "PhotoBackupPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-ios")
            ],
            path: "ios/Sources/PhotoBackupPlugin")
    ]
)
