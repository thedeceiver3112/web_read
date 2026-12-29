"""Run from cPanel Python Selector to switch routing back without a Git reset."""
from deploy_api import API, BACKUP, ROUTE, write

if __name__ == "__main__":
    route = (BACKUP / "php.htaccess").read_bytes()
    if b"RewriteRule ^ index.php" not in route or not (API / "index.php").is_file():
        raise RuntimeError("Missing PHP backup")
    write(ROUTE, route, 0o644)
    print("Restored PHP route.")
