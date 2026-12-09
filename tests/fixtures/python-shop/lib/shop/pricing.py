PRICES = {"apple": 3, "pear": 4}


def price(sku: str) -> int:
    return PRICES[sku]


def reprice_all():
    # Deferred: this import runs when the function is called, not when the
    # module loads, so the orders <-> pricing cycle cannot fail at load time.
    from shop import orders

    return [orders.Order]
