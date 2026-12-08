from shop.orders import Order


def test_total():
    assert Order(None, []).total() == 0
