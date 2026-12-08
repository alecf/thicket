from pkg.pricing import discounted


def total(prices):
    return sum(discounted(p) for p in prices)


def describe(order):
    count = len(order)
    if count == 0:
        return "an empty order"
    if count == 1:
        return "an order of one item"
    first = order[0]
    rest = count - 1
    return f"an order of {first} and {rest} more"
