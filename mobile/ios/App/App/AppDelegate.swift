import UIKit
import Capacitor

class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Sauvegarde automatique des photos (plugin local plugins/photo-backup) : tâches de fond déclarées ici,
        // iOS l'exige pendant le lancement.
        if let boot = NSClassFromString("PhotoBackupBoot") as? NSObject.Type {
            _ = boot.perform(NSSelectorFromString("register"))
        }
        return true
    }

    // Envois des originaux terminés pendant que l'appli était fermée
    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
        if let boot = NSClassFromString("PhotoBackupBoot") as? NSObject.Type {
            let block: @convention(block) () -> Void = completionHandler
            _ = boot.perform(NSSelectorFromString("handleEvents:completion:"), with: identifier, with: unsafeBitCast(block, to: AnyObject.self))
        } else {
            completionHandler()
        }
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        ApplicationDelegateProxy.shared.application(application, supportedInterfaceOrientationsFor: window)
    }
}
